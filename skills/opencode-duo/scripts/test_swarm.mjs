#!/usr/bin/env node
/**
 * test_swarm.mjs — End-to-end tests for opencode-duo v3.6.0 Restricted Parallel Swarm.
 * Tests real Git repos, real Git worktrees, OS read-only protection, atomic 9-model queue,
 * batch checkpoints, repair=3, model_switch=3, checkpoint reset on timeout/stall/404,
 * task-level rework/replan/swarm_runs caps, Ollama qwen3:4b MCP enricher, and Integration Gate.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertSafeChildPath,
  auditWorktreeChanges,
  buildBalancedBatches,
  computeOwnershipDigest,
  detectCrossLaneImports,
  evaluateSwarmWorkload,
  validateOwnershipManifest,
} from './ownership_guard.mjs';
import { checkFrozenViolations, evaluatePlanQuality, parseFindingsMarkdownWithMeta } from './audit_validator.mjs';
import { runIntegrationGate } from './integration_gate.mjs';
import { initModelRegistry, readModelRegistry, reserveNextFallbackModel, resetModelsForNewIteration } from './fallback_queue.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNNER = path.join(__dirname, 'opencode_runner.mjs');
const A1_PRIMARY = 'opencode/deepseek-v4.1-flash-free';
const A2_PRIMARY = 'opencode/muse-ember-1.1-free';
const QUEUE_MODELS = [
  'opencode/big-pickle',
  'opencode/mimo-v2.6-flash-free',
  'opencode/hy4-flash-free',
  'opencode/iceman-free',
  'opencode/flint-v1.1-free',
  'opencode/nemotron-3.5-super-vl-free',
  'opencode/nemotron-3.5-lightning-free',
  'opencode/subq-savant-1.4-free',
];
const ALL_MODELS = [A1_PRIMARY, A2_PRIMARY, ...QUEUE_MODELS];
const IS_WIN = process.platform === 'win32';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir) {
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', shell: false });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git('init', '-b', 'feat/swarm-test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'contract.js'), 'export const CONTRACT = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'a1.js'), 'export const a1 = () => 0;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'a2.js'), 'export const a2 = () => 0;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'unowned.js'), 'export const unowned = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.duo-loop/\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'chore: foundation baseline');
  return git('rev-parse', 'HEAD');
}

function createMockBin(tmpRoot) {
  const mockScript = path.join(tmpRoot, 'mock_swarm_opencode.mjs');
  const src = `
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const scenarioFile = process.env.MOCK_SCENARIO_FILE;
const eventsFile = process.env.MOCK_EVENTS_FILE;
const modelsEnv = process.env.MOCK_MODELS;
const cwd = process.cwd();

if (args[0] === '--version') { console.log('opencode mock 2.6.6'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'list') { console.log('mock: authenticated'); process.exit(0); }
if (args[0] === 'models') {
  const list = modelsEnv ? JSON.parse(modelsEnv) : ${JSON.stringify(ALL_MODELS)};
  console.log(list.join('\\n'));
  process.exit(0);
}

const getFlag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
};
const model = getFlag('--model');
const session = getFlag('--session');
const file = getFlag('--file');
const lane = cwd.replace(/\\\\/g, '/').includes('/worktrees/agent-02') ? 'agent-02' : 'agent-01';
const startMs = Date.now();

const appendEvent = (ev) => {
  const line = JSON.stringify({ lane, model, session, file, cwd, ...ev }) + '\\n';
  fs.appendFileSync(eventsFile, line, 'utf8');
};

// Count prior calls for this lane safely via line scan
let laneCalls = 0;
if (fs.existsSync(eventsFile)) {
  const lines = fs.readFileSync(eventsFile, 'utf8').split(/\\r?\\n/).filter(Boolean);
  for (const l of lines) {
    try {
      const o = JSON.parse(l);
      if (o.lane === lane && o.phase === 'start') laneCalls += 1;
    } catch {}
  }
}
appendEvent({ phase: 'start', call: laneCalls, ts: startMs });

const scenarios = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
const laneSteps = scenarios[lane] || [{ exitCode: 0 }];
const step = laneSteps[Math.min(laneCalls, laneSteps.length - 1)];

const writeStepEdit = () => {
  if (step.editFile) {
    const full = path.join(cwd, step.editFile);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (step.appendContent) fs.appendFileSync(full, step.appendContent, 'utf8');
    else fs.writeFileSync(full, step.editContent ?? '// edited\\n', 'utf8');
  }
};

const finish = () => {
  if (step.checkReadOnlyFile) {
    const target = path.join(cwd, step.checkReadOnlyFile);
    let writeBlocked = false;
    try {
      fs.appendFileSync(target, '// unauthorized\\n', 'utf8');
    } catch (e) {
      writeBlocked = e && (e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS');
    }
    appendEvent({ phase: 'readonly_check', fileChecked: step.checkReadOnlyFile, writeBlocked });
  }
  if (step.forceEditFile) {
    const full = path.join(cwd, step.forceEditFile);
    try { fs.chmodSync(full, 0o644); } catch {}
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, step.forceEditContent ?? '// forced\\n', 'utf8');
  }
  if (!step.editBeforeSleep) writeStepEdit();
  if (step.deleteFile) {
    const full = path.join(cwd, step.deleteFile);
    try { fs.chmodSync(full, 0o644); } catch {}
    if (fs.existsSync(full)) fs.unlinkSync(full);
  }
  if (step.stdout) process.stdout.write(step.stdout);
  if (step.stderr) process.stderr.write(step.stderr);
  appendEvent({ phase: 'end', call: laneCalls, ts: Date.now(), exitCode: step.exitCode ?? 0 });
  process.exit(step.exitCode ?? 0);
};

if (step.editBeforeSleep) writeStepEdit();
if (step.sleepMs) setTimeout(finish, step.sleepMs);
else finish();
`;
  fs.writeFileSync(mockScript, src.trimStart(), 'utf8');
  if (IS_WIN) {
    const cmdShim = path.join(tmpRoot, 'mock_swarm.cmd');
    fs.writeFileSync(cmdShim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
    return cmdShim;
  }
  const shShim = path.join(tmpRoot, 'mock_swarm.sh');
  fs.writeFileSync(shShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
  fs.chmodSync(shShim, 0o755);
  return shShim;
}

function runRunner(args, env) {
  const res = spawnSync(process.execPath, [RUNNER, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    shell: false,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    throw new Error(`Non-JSON output (exit=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  }
  return { exitCode: res.status, json, stderr: res.stderr };
}

function readEvents(eventsFile) {
  if (!fs.existsSync(eventsFile)) return [];
  return fs.readFileSync(eventsFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function setupSwarm(tmpRoot, mockBin, taskId, customModels = null) {
  const repoDir = path.join(tmpRoot, `repo-${taskId}`);
  fs.mkdirSync(repoDir, { recursive: true });
  const baseCommit = initGitRepo(repoDir);
  const scenarioFile = path.join(tmpRoot, `scen-${taskId}.json`);
  const eventsFile = path.join(tmpRoot, `ev-${taskId}.jsonl`);
  const env = {
    OPENCODE_BIN: mockBin,
    MOCK_SCENARIO_FILE: scenarioFile,
    MOCK_EVENTS_FILE: eventsFile,
    ...(customModels ? { MOCK_MODELS: JSON.stringify(customModels) } : {}),
  };

  const ownPath = path.join(tmpRoot, `own-${taskId}.json`);
  fs.writeFileSync(ownPath, JSON.stringify({
    'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
    'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
  }, null, 2), 'utf8');

  const ifPath = path.join(tmpRoot, `if-${taskId}.md`);
  fs.writeFileSync(ifPath, `# Shared Interfaces ${taskId}\n`, 'utf8');

  const initRes = runRunner([
    'init', '--cwd', repoDir, '--task', taskId,
    '--ownership', ownPath, '--interfaces', ifPath,
    '--frozen-files', 'src/contract.js',
  ], env);
  assert.equal(initRes.exitCode, 0, `init failed: ${JSON.stringify(initRes.json)}`);

  const taskDir = path.join(repoDir, '.duo-loop', taskId);
  fs.writeFileSync(path.join(taskDir, 'spec.md'), `# Spec ${taskId}\n`, 'utf8');
  fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), `# Handoff A1\n`, 'utf8');
  fs.writeFileSync(path.join(taskDir, 'agent-02', 'handoff.md'), `# Handoff A2\n`, 'utf8');

  const setScenario = (scen) => {
    fs.writeFileSync(scenarioFile, JSON.stringify(scen, null, 2), 'utf8');
    if (fs.existsSync(eventsFile)) fs.unlinkSync(eventsFile);
  };
  const cleanup = () => runRunner(['cleanup-worktrees', '--cwd', repoDir, '--task', taskId, '--delete-branches'], env);
  return { repoDir, taskDir, baseCommit, env, eventsFile, setScenario, cleanup };
}

const jText = (sid, text) => JSON.stringify({ type: 'text', sessionID: sid, part: { text } }) + '\n';
const jErr = (sid, err) => JSON.stringify({ type: 'error', sessionID: sid, error: err }) + '\n';

const tmpRoot = makeTempDir('opencode-duo-swarm-');
try {
  const mockBin = createMockBin(tmpRoot);

  // S1: Parallel execution + same baseline + clean integration + integration test PASS
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S1-PARALLEL');
    t.setScenario({
      'agent-01': [{ sleepMs: 400, exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 11;\n', stdout: jText('s1_a1', 'a1 done') }],
      'agent-02': [{ sleepMs: 400, exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 22;\n', stdout: jText('s1_a2', 'a2 done') }],
    });
    const res = runRunner([
      'run', '--cwd', t.repoDir, '--task', 'S1-PARALLEL',
      '--integration-cmd', 'node -e "import(\'./src/a1.js\').then(async m=>{const n=await import(\'./src/a2.js\'); if(m.a1()+n.a2()!==33) process.exit(1);})"',
      '--retry-delay-ms', '10',
    ], t.env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    assert.equal(res.json.integration.status, 'INTEGRATED');
    assert.equal(res.json.integration.passed, true);
    assert.equal(res.json.integration.base_commit, t.baseCommit);

    const evs = readEvents(t.eventsFile);
    const a1s = evs.find((e) => e.lane === 'agent-01' && e.phase === 'start');
    const a1e = evs.find((e) => e.lane === 'agent-01' && e.phase === 'end');
    const a2s = evs.find((e) => e.lane === 'agent-02' && e.phase === 'start');
    const a2e = evs.find((e) => e.lane === 'agent-02' && e.phase === 'end');
    assert.ok(a1s.ts < a2e.ts && a2s.ts < a1e.ts, 'Both lanes must overlap in execution time (true parallelism)');
    assert.notEqual(a1s.cwd, a2s.cwd, 'Worktrees must be isolated');
    assert.ok(fs.readFileSync(path.join(t.repoDir, 'src', 'a1.js'), 'utf8').includes('11'));
    assert.ok(fs.readFileSync(path.join(t.repoDir, 'src', 'a2.js'), 'utf8').includes('22'));
    t.cleanup();
    console.log('PASS S1: True parallel execution, isolated worktrees, clean integration');
  }

  // S2: DeepSeek fails -> Agent 01 falls back to Hy4 Flash; Agent 02 unaffected on MiMo
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S2-A1-FALLBACK');
    t.setScenario({
      'agent-01': [
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s2_a1', 'model not found') },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 101;\n', stdout: jText('s2_a1_fb', 'recovered') },
      ],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 202;\n', stdout: jText('s2_a2', 'ok') },
      ],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S2-A1-FALLBACK', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    assert.equal(res.json.agents['agent-01'].active_model, 'opencode/big-pickle');
    assert.equal(res.json.agents['agent-01'].used_fallback, true);
    assert.equal(res.json.agents['agent-02'].active_model, A2_PRIMARY);
    assert.equal(res.json.agents['agent-02'].used_fallback, false);
    assert.ok(fs.existsSync(path.join(t.taskDir, 'agent-01', 'iter-01', 'recovery.md')));
    t.cleanup();
    console.log('PASS S2: Agent 01 fallback to Big Pickle while Agent 02 stays on Muse Ember 1.1');
  }

  // S3: MiMo fails -> Agent 02 falls back from queue; Agent 01 unaffected on DeepSeek
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S3-A2-FALLBACK');
    t.setScenario({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n', stdout: jText('s3_a1', 'ok') },
      ],
      'agent-02': [
        { exitCode: 1, stderr: 'HTTP 503 Service Unavailable', stdout: jErr('s3_a2', 'HTTP 503') },
        { exitCode: 1, stderr: 'HTTP 503 Service Unavailable', stdout: jErr('s3_a2', 'HTTP 503') },
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n', stdout: jText('s3_a2_fb', 'recovered') },
      ],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S3-A2-FALLBACK', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    assert.equal(res.json.agents['agent-01'].active_model, A1_PRIMARY);
    assert.equal(res.json.agents['agent-02'].active_model, 'opencode/big-pickle');
    assert.equal(res.json.agents['agent-02'].retry_count, 1);
    t.cleanup();
    console.log('PASS S3: Agent 02 retries 1x then falls back while Agent 01 stays on DeepSeek');
  }

  // S4: Both fail simultaneously -> atomic reservation gives 2 DISTINCT models!
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S4-BOTH-FALLBACK');
    t.setScenario({
      'agent-01': [
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s4_a1', '404') },
        { sleepMs: 100, exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 4;\n', stdout: jText('s4_a1_fb', 'ok') },
      ],
      'agent-02': [
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s4_a2', '404') },
        { sleepMs: 100, exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 5;\n', stdout: jText('s4_a2_fb', 'ok') },
      ],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S4-BOTH-FALLBACK', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    const m1 = res.json.agents['agent-01'].active_model;
    const m2 = res.json.agents['agent-02'].active_model;
    assert.notEqual(m1, m2, `Shared queue must NOT assign same model (${m1}) to both lanes`);
    assert.ok(QUEUE_MODELS.includes(m1) && QUEUE_MODELS.includes(m2));
    t.cleanup();
    console.log(`PASS S4: Simultaneous fallback reserved distinct models (${m1}, ${m2})`);
  }

  // S5: OS read-only blocks peer edit & forced edit triggers OWNERSHIP_VIOLATION (exit 3)
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S5-PEER-EDIT-BLOCKED');
    t.setScenario({
      'agent-01': [
        { exitCode: 1, stderr: 'HTTP 404 model not found' },
        { exitCode: 0, checkReadOnlyFile: 'src/a2.js', forceEditFile: 'src/a2.js', forceEditContent: '// hijacked\n', editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' },
      ],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' },
      ],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S5-PEER-EDIT-BLOCKED', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 3, JSON.stringify(res.json));
    assert.equal(res.json.status, 'OWNERSHIP_VIOLATION');
    const roEv = readEvents(t.eventsFile).find((e) => e.phase === 'readonly_check');
    assert.equal(roEv.writeBlocked, true, 'OS read-only attribute must block direct write to peer file');
    // Main workspace must NOT contain hijacked change
    assert.equal(fs.readFileSync(path.join(t.repoDir, 'src', 'a2.js'), 'utf8'), 'export const a2 = () => 0;\n');
    t.cleanup();
    console.log('PASS S5: Peer file read-only blocked direct write & forced edit caught (exit 3)');
  }

  // S6: Context-aware fallback preserves partial edits on same file without reset/revert
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S6-PARTIAL-RESUME');
    t.setScenario({
      'agent-01': [
        { exitCode: 0, sleepMs: 2500, editFile: 'src/a1.js', editContent: '// PARTIAL_LINE_1\n' },
        { exitCode: 0, appendContent: '// RESUMED_LINE_2\n', editFile: 'src/a1.js', stdout: jText('s6_a1_fb', 'resumed') },
      ],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 9;\n' },
      ],
    });
    // Wait: sleepMs 2500 with timeout-sec 1 kills process before editFile unless written immediately.
    // Use HTTP 503 (non timeout|stall|404) after partial write to verify partial edits are preserved on retry+failover
    // (while v3.0 resets uncommitted edits on timeout|stall|404 — covered in S30b!).
    t.setScenario({
      'agent-01': [
        { exitCode: 1, editFile: 'src/a1.js', editContent: '// PARTIAL_LINE_1\n', stderr: 'HTTP 503 service unavailable' },
        { exitCode: 1, stderr: 'HTTP 503 service unavailable' },
        { exitCode: 0, editFile: 'src/a1.js', appendContent: '// RESUMED_LINE_2\n', stdout: jText('s6_a1_fb', 'resumed') },
      ],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 9;\n' },
      ],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S6-PARTIAL-RESUME', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    const finalA1 = fs.readFileSync(path.join(t.repoDir, 'src', 'a1.js'), 'utf8');
    assert.ok(finalA1.includes('PARTIAL_LINE_1') && finalA1.includes('RESUMED_LINE_2'), `Partial edit lost: ${finalA1}`);
    const evs = readEvents(t.eventsFile);
    const fbStart = evs.find((e) => e.lane === 'agent-01' && e.phase === 'start' && e.call === 2);
    assert.ok(fbStart.file.replace(/\\/g, '/').endsWith('recovery.md'), 'Fallback must receive recovery.md');
    t.cleanup();
    console.log('PASS S6: Non-reset failover (HTTP 503) preserves partial edits & resumes via recovery.md');
  }

  // S7: Agent 01 finishes READY while Agent 02 is still running & falling back (A1 NOT re-run)
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S7-WAIT-FOR-BOTH');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 7;\n' }],
      'agent-02': [
        { sleepMs: 300, exitCode: 1, stderr: 'HTTP 404 model not found' },
        { sleepMs: 250, exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 8;\n' },
      ],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S7-WAIT-FOR-BOTH', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    const a1Starts = readEvents(t.eventsFile).filter((e) => e.lane === 'agent-01' && e.phase === 'start');
    assert.equal(a1Starts.length, 1, 'READY Agent 01 must NOT be re-run when Agent 02 falls back');
    t.cleanup();
    console.log('PASS S7: Agent 01 stays READY once while waiting for Agent 02 fallback');
  }

  // S8: Ownership violation via unauthorized file deletion -> exit 3
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S8-OWN-DELETE');
    t.setScenario({
      'agent-01': [{ exitCode: 0, deleteFile: 'src/unowned.js', editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S8-OWN-DELETE', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 3, JSON.stringify(res.json));
    assert.equal(res.json.status, 'OWNERSHIP_VIOLATION');
    t.cleanup();
    console.log('PASS S8: Unauthorized file deletion blocked (exit 3)');
  }

  // S9: Frozen files violation -> exit 3, blocked immediately without fallback
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S9-FROZEN');
    t.setScenario({
      'agent-01': [
        { exitCode: 1, forceEditFile: 'src/contract.js', forceEditContent: 'export const CONTRACT = 999;\n', stderr: 'HTTP 503' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'should never run' },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S9-FROZEN', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 3, JSON.stringify(res.json));
    assert.equal(res.json.status, 'SCOPE_VIOLATION');
    const a1Calls = readEvents(t.eventsFile).filter((e) => e.lane === 'agent-01' && e.phase === 'start');
    assert.equal(a1Calls.length, 1, 'Frozen violation must block fallback immediately');
    t.cleanup();
    console.log('PASS S9: Frozen file violation stops immediately without fallback (exit 3)');
  }

  // S10: Integration conflict -> exit 6, zero silent overwrite
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S10-CONFLICT');
    // Modify src/a1.js directly in main workspace so applying A1 patch conflicts!
    fs.writeFileSync(path.join(t.repoDir, 'src', 'a1.js'), 'export const a1 = () => 9999; // user local conflict\n', 'utf8');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 11;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 22;\n' }],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S10-CONFLICT', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 6, JSON.stringify(res.json));
    assert.equal(res.json.status, 'INTEGRATION_CONFLICT');
    assert.ok(fs.readFileSync(path.join(t.repoDir, 'src', 'a1.js'), 'utf8').includes('9999'), 'Must NEVER silently overwrite');
    t.cleanup();
    console.log('PASS S10: Integration conflict aborted safely (exit 6, no silent overwrite)');
  }

  // S11: Runner crash/stop & recovery (--resume) reclaims dead PID lock & skips READY Agent 01
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S11-RESUME');
    // First run: Agent 01 READY, Agent 02 fails non-op (simulating interrupted lane)
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 1, stderr: 'SyntaxError: simulated crash' }],
    });
    const r1 = runRunner(['run', '--cwd', t.repoDir, '--task', 'S11-RESUME', '--retry-delay-ms', '10'], t.env);
    assert.equal(r1.exitCode, 1);
    assert.equal(r1.json.agents['agent-01'].status, 'READY');

    // Plant stale dead-PID lock on agent-02
    fs.writeFileSync(path.join(t.taskDir, 'agent-02', '.lock'), JSON.stringify({ pid: 999999, owner: 'swarm-lane' }), 'utf8');

    t.setScenario({
      'agent-01': [{ exitCode: 1, stderr: 'SHOULD NOT RUN' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const r2 = runRunner(['run', '--cwd', t.repoDir, '--task', 'S11-RESUME', '--resume', '--retry-delay-ms', '10'], t.env);
    assert.equal(r2.exitCode, 0, JSON.stringify(r2.json));
    const a1Calls = readEvents(t.eventsFile).filter((e) => e.lane === 'agent-01' && e.phase === 'start');
    assert.equal(a1Calls.length, 0, 'Resume must skip already-READY Agent 01');
    t.cleanup();
    console.log('PASS S11: --resume reclaimed stale lock, skipped READY lane, and integrated');
  }

  // S12: Prose-only exit 0 (NOT READY, no switch), Global Auth STOP (43), Queue Exhausted preserves peer READY, targeted REWORK
  {
    // S12a: Prose-only exit 0
    const t = setupSwarm(tmpRoot, mockBin, 'S12-PROSE-ONLY');
    t.setScenario({
      'agent-01': [{ exitCode: 0, stdout: jText('s12_a1', 'I analyzed the code and recommend changes.') }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const r = runRunner(['run', '--cwd', t.repoDir, '--task', 'S12-PROSE-ONLY', '--retry-delay-ms', '10'], t.env);
    assert.equal(r.exitCode, 1);
    assert.equal(r.json.agents['agent-01'].status, 'INCOMPLETE_NO_CHANGES');
    assert.equal(r.json.agents['agent-01'].used_fallback, false, 'Prose-only must NOT switch model');
    t.cleanup();

    // S12b: Global auth failure -> STOP_ESCALATION (exit 43) immediately without cycling queue
    const t2 = setupSwarm(tmpRoot, mockBin, 'S12-GLOBAL-AUTH');
    t2.setScenario({
      'agent-01': [{ exitCode: 1, stderr: 'Global authentication failed: opencode login required' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const r2 = runRunner(['run', '--cwd', t2.repoDir, '--task', 'S12-GLOBAL-AUTH', '--retry-delay-ms', '10'], t2.env);
    assert.equal(r2.exitCode, 43);
    assert.equal(r2.json.status, 'STOP_ESCALATION');
    assert.equal(r2.json.agents['agent-01'].failover_count, 0, 'Global auth must NOT cycle queue');
    assert.equal(r2.json.agents['agent-02'].status, 'READY', 'Healthy peer lane preserved');
    t2.cleanup();

    // S12c: Targeted queue exhaustion (only 2 models total) preserves Agent 02 READY
    const t3 = setupSwarm(tmpRoot, mockBin, 'S12-QUEUE-EXHAUST', [A1_PRIMARY, A2_PRIMARY]);
    t3.setScenario({
      'agent-01': [{ exitCode: 1, stderr: 'HTTP 404 model not found' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const r3 = runRunner(['run', '--cwd', t3.repoDir, '--task', 'S12-QUEUE-EXHAUST', '--retry-delay-ms', '10'], t3.env);
    assert.equal(r3.exitCode, 43);
    assert.equal(r3.json.agents['agent-01'].status, 'STOP_ESCALATION');
    assert.equal(r3.json.agents['agent-02'].status, 'READY');
    t3.cleanup();

    // S12d: Doctor refuses single-model setup (dual_lane_ready: false) & reports decoupled agy_fast + pakai (sistem) metadata
    const docSingle = runRunner(['doctor', '--cwd', tmpRoot, '--skip-ollama'], {
      OPENCODE_BIN: mockBin,
      MOCK_MODELS: JSON.stringify([A1_PRIMARY]),
    });
    assert.equal(docSingle.exitCode, 127);
    assert.equal(docSingle.json.dual_lane_ready, false);
    assert.equal(docSingle.json.agy_fast?.decoupled, true);
    assert.equal(docSingle.json.pakai?.decoupled, true);
    assert.equal(docSingle.json.pakai?.pack, 'sistem');
    assert.equal(docSingle.json.pakai?.lazy_load, true);

    // S12d-pakai: Missing PAKAI_INDEX never blocks doctor readiness
    const missingPakaiPath = path.join(tmpRoot, 'does-not-exist-INDEX.md');
    const docMissingPakai = runRunner(['doctor', '--cwd', tmpRoot, '--skip-ollama'], {
      OPENCODE_BIN: mockBin,
      MOCK_MODELS: JSON.stringify([A1_PRIMARY]),
      PAKAI_INDEX: missingPakaiPath,
    });
    assert.equal(docMissingPakai.exitCode, 127);
    assert.equal(docMissingPakai.json.dual_lane_ready, false);
    assert.equal(docMissingPakai.json.pakai?.decoupled, true);
    assert.equal(docMissingPakai.json.pakai?.pack, 'sistem');
    assert.equal(docMissingPakai.json.pakai?.lazy_load, true);
    assert.notEqual(docMissingPakai.json.pakai?.index_source, 'env');
    assert.equal(/pakai/i.test(docMissingPakai.json.hint || ''), false, 'Missing PAKAI_INDEX must never be reported as a doctor blocker');

    // S12e: Existing root `.duo-loop/<TASK-ID>/.lock` blocks concurrent swarm runs (exit 5)
    const tLock = setupSwarm(tmpRoot, mockBin, 'S12-ROOT-LOCK');
    const docReadyWithMissingPakai = runRunner(['doctor', '--cwd', tLock.repoDir, '--skip-ollama'], {
      OPENCODE_BIN: mockBin,
      MOCK_MODELS: JSON.stringify([A1_PRIMARY, A2_PRIMARY]),
      PAKAI_INDEX: missingPakaiPath,
    });
    assert.equal(docReadyWithMissingPakai.exitCode, 0, JSON.stringify(docReadyWithMissingPakai.json));
    assert.equal(docReadyWithMissingPakai.json.ready, true);
    assert.equal(docReadyWithMissingPakai.json.pakai?.pack, 'sistem');
    assert.equal(docReadyWithMissingPakai.json.pakai?.decoupled, true);
    assert.equal(docReadyWithMissingPakai.json.pakai?.lazy_load, true);
    assert.notEqual(docReadyWithMissingPakai.json.pakai?.index_source, 'env');
    const rootLockFile = path.join(tLock.taskDir, '.lock');
    fs.writeFileSync(rootLockFile, JSON.stringify({ pid: process.pid, owner: 'swarm' }), 'utf8');
    const rLocked = runRunner(['run', '--cwd', tLock.repoDir, '--task', 'S12-ROOT-LOCK', '--retry-delay-ms', '10'], tLock.env);
    assert.equal(rLocked.exitCode, 5, JSON.stringify(rLocked.json));
    assert.equal(rLocked.json.status, 'LOCKED');
    fs.unlinkSync(rootLockFile);
    tLock.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const rUnlocked = runRunner(['run', '--cwd', tLock.repoDir, '--task', 'S12-ROOT-LOCK', '--retry-delay-ms', '10'], tLock.env);
    assert.equal(rUnlocked.exitCode, 0, JSON.stringify(rUnlocked.json));
    assert.equal(fs.existsSync(rootLockFile), false, 'Root .lock must be released cleanly after swarm finishes');
    tLock.cleanup();

    console.log('PASS S12: Prose-only guard, global auth STOP (43), queue exhaustion preservation, dual-lane doctor, agy_fast + pakai (sistem) metadata, root .lock');
  }

  // S13: Evidence guard for REWORK — reject missing/speculative/locationless findings, accept verified evidence
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S13-EVIDENCE-GUARD');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 11;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 22;\n' }],
    });
    const rInit = runRunner(['run', '--cwd', t.repoDir, '--task', 'S13-EVIDENCE-GUARD', '--retry-delay-ms', '10'], t.env);
    assert.equal(rInit.exitCode, 0, JSON.stringify(rInit.json));

    // 1. Missing --open-findings
    const rNoIds = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S13-EVIDENCE-GUARD', '--decision', 'REWORK', '--agents', 'agent-01'], t.env);
    assert.equal(rNoIds.exitCode, 1);
    assert.equal(rNoIds.json.status, 'MISSING_FINDINGS');

    // 2. Missing findings.md file
    const rNoFile = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S13-EVIDENCE-GUARD', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01'], t.env);
    assert.equal(rNoFile.exitCode, 1);
    assert.equal(rNoFile.json.status, 'UNVERIFIED_FINDING_EVIDENCE');

    const findingsFile = path.join(t.taskDir, 'iter-01', 'findings.md');
    fs.mkdirSync(path.dirname(findingsFile), { recursive: true });

    // 3. Speculative evidence rejected
    fs.writeFileSync(findingsFile, [
      '# Audit Findings',
      '| ID | Severity | Status | Lane | Lokasi (`file:baris`) | Deskripsi | Bukti / Reproduksi |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-01 | MAJOR | OPEN | agent-01 | `src/a1.js:1` | Kemungkinan salah | Dugaan saja sepertinya bug |',
    ].join('\n'), 'utf8');
    const rSpec = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S13-EVIDENCE-GUARD', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01'], t.env);
    assert.equal(rSpec.exitCode, 1);
    assert.equal(rSpec.json.status, 'UNVERIFIED_FINDING_EVIDENCE');

    // 4. Placeholder location rejected
    fs.writeFileSync(findingsFile, [
      '# Audit Findings',
      '| ID | Severity | Status | Lane | Lokasi (`file:baris`) | Deskripsi | Bukti / Reproduksi |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-01 | MAJOR | OPEN | agent-01 | - | Bug nilai salah | node test exit 1: expected 12 got 11 |',
    ].join('\n'), 'utf8');
    const rNoLoc = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S13-EVIDENCE-GUARD', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01'], t.env);
    assert.equal(rNoLoc.exitCode, 1);
    assert.equal(rNoLoc.json.status, 'UNVERIFIED_FINDING_EVIDENCE');

    // 5. Concrete file:line + reproducible evidence accepted
    fs.writeFileSync(findingsFile, [
      '# Audit Findings',
      '| ID | Severity | Status | Lane | Lokasi (`file:baris`) | Deskripsi | Bukti / Reproduksi |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-01 | MAJOR | OPEN | agent-01 | `src/a1.js:1` | Return value mismatch | `node -e "import(\'./src/a1.js\')"` returned 11 instead of 12 |',
    ].join('\n'), 'utf8');
    const rOk = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S13-EVIDENCE-GUARD', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01'], t.env);
    assert.equal(rOk.exitCode, 0, JSON.stringify(rOk.json));
    assert.equal(rOk.json.decision, 'REWORK');
    assert.equal(rOk.json.verified_findings?.length, 1);
    t.cleanup();
    console.log('PASS S13: Evidence guard blocks guesswork/locationless REWORK and accepts verified findings');
  }

  // S14: Direct user escalation after rework #3 (MAX_REWORK_REACHED, exit 2)
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S14-MAX-REWORK');
    const resetMain = () => spawnSync('git', ['checkout', '--', '.'], { cwd: t.repoDir, encoding: 'utf8', shell: false });
    const writeValidFinding = (iterNum, val) => {
      const f = path.join(t.taskDir, `iter-${String(iterNum).padStart(2, '0')}`, 'findings.md');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, [
        '# Audit Findings',
        '| ID | Severity | Status | Lane | Lokasi (`file:baris`) | Deskripsi | Bukti / Reproduksi |',
        '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
        `| F-01 | MAJOR | OPEN | agent-01 | \`src/a1.js:1\` | Return mismatch | \`node test\` returned ${val} instead of 99 |`,
      ].join('\n'), 'utf8');
    };

    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    assert.equal(runRunner(['run', '--cwd', t.repoDir, '--task', 'S14-MAX-REWORK', '--retry-delay-ms', '10'], t.env).exitCode, 0);

    // Execute 3 allowed rework cycles (rework_count 1 -> 2 -> 3)
    for (let rw = 1; rw <= 3; rw += 1) {
      writeValidFinding(rw, rw);
      const ev = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S14-MAX-REWORK', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01'], t.env);
      assert.equal(ev.exitCode, 0, `rework #${rw} eval-update failed: ${JSON.stringify(ev.json)}`);
      assert.equal(ev.json.rework_count, rw);
      assert.equal(ev.json.max_rework_reached, false, 'Authorizing rework #3 must NOT falsely mark max_rework_reached');
      if (rw === 3) assert.equal(ev.json.last_rework_attempt, true);
      resetMain();
      t.setScenario({
        'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: `export const a1 = () => ${rw + 1};\n` }],
      });
      const rRun = runRunner(['run', '--cwd', t.repoDir, '--task', 'S14-MAX-REWORK', '--agents', 'agent-01', '--retry-delay-ms', '10'], t.env);
      assert.equal(rRun.exitCode, 0, `rework #${rw} run failed: ${JSON.stringify(rRun.json)}`);
    }

    // PASS MUST still be allowed after rework #3 finishes (rework_count === 3) once verify + findings.md + audit-report + audit-check exist!
    const vPass = runRunner(['verify', '--cwd', t.repoDir, '--task', 'S14-MAX-REWORK', '--cmd', 'node -e "process.exit(0)"'], t.env);
    assert.equal(vPass.exitCode, 0, JSON.stringify(vPass.json));
    const reportPath = path.join(t.taskDir, 'iter-04', 'audit-report.md');
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, '# Audit Report iter-04\nAll checks passed independently.\n', 'utf8');
    fs.writeFileSync(path.join(t.taskDir, 'iter-04', 'findings.md'), '# Audit Findings iter-04\n| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |\n| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n', 'utf8');
    assert.equal(runRunner(['audit-check', '--cwd', t.repoDir, '--task', 'S14-MAX-REWORK'], t.env).exitCode, 0);
    const evPass = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S14-MAX-REWORK', '--decision', 'PASS'], t.env);
    assert.equal(evPass.exitCode, 0, `PASS after rework #3 must succeed: ${JSON.stringify(evPass.json)}`);
    assert.equal(evPass.json.decision, 'PASS');
    assert.equal(evPass.json.human_approval_required, true);
    assert.equal(evPass.json.final_decision_owner, 'USER');

    // After rework #3 finishes (iter-04), a 4th REWORK must STOP and escalate directly (exit 2)
    writeValidFinding(4, 4);
    const ev4 = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S14-MAX-REWORK', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01'], t.env);
    assert.equal(ev4.exitCode, 2, JSON.stringify(ev4.json));
    assert.equal(ev4.json.status, 'MAX_REWORK_REACHED');
    assert.equal(ev4.json.escalation_required, true);
    assert.equal(ev4.json.action, 'ESCALATE_TO_USER');

    // Swarm run without --force-override must also block with exit 2
    const rBlocked = runRunner(['run', '--cwd', t.repoDir, '--task', 'S14-MAX-REWORK', '--agents', 'agent-01', '--retry-delay-ms', '10'], t.env);
    assert.equal(rBlocked.exitCode, 2, JSON.stringify(rBlocked.json));
    assert.equal(rBlocked.json.status, 'MAX_REWORK_REACHED');
    assert.equal(rBlocked.json.action, 'ESCALATE_TO_USER');

    // Explicit user override still works
    const evOverride = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S14-MAX-REWORK', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01', '--force-override'], t.env);
    assert.equal(evOverride.exitCode, 0, JSON.stringify(evOverride.json));
    t.cleanup();
    console.log('PASS S14: Direct escalation enforced after rework #3 (exit 2 on eval-update & run, override allowed)');
  }

  // S15: Hybrid Workload Guard (overload, skew block + override, cross-lane import, balanced adaptive timeout)
  {
    const mkRepo = (taskId, filesMap) => {
      const repoDir = path.join(tmpRoot, `repo-${taskId}`);
      fs.mkdirSync(repoDir, { recursive: true });
      const git = (...args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', shell: false });
        if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
        return r.stdout.trim();
      };
      git('init', '-b', 'feat/wl-test');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test User');
      fs.writeFileSync(path.join(repoDir, '.gitignore'), '.duo-loop/\n', 'utf8');
      for (const [rel, body] of Object.entries(filesMap)) {
        const full = path.join(repoDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body, 'utf8');
      }
      git('add', '.');
      git('commit', '-m', 'chore: baseline');
      return repoDir;
    };
    const env = { OPENCODE_BIN: mockBin };

    // S15a: Overload (>8 files per lane) blocked
    {
      const a1Files = Array.from({ length: 9 }, (_, i) => `src/f${i}.js`);
      const repoDir = mkRepo('S15A-OVERLOAD', Object.fromEntries([...a1Files, 'src/b0.js'].map((f) => [f, 'export const x = 1;\n'])));
      const ownPath = path.join(tmpRoot, 'own-s15a.json');
      fs.writeFileSync(ownPath, JSON.stringify({
        'agent-01': { primary_model: A1_PRIMARY, editable_files: a1Files },
        'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/b0.js'] },
      }), 'utf8');
      const r = runRunner(['init', '--cwd', repoDir, '--task', 'S15A', '--ownership', ownPath], env);
      assert.equal(r.exitCode, 1);
      assert.equal(r.json.status, 'WORKLOAD_OVERLOAD');
    }

    // S15b: Skew >85% (6 files vs 1 file = 86% vs 14%) blocked, then --allow-imbalanced overrides
    {
      const a1Files = Array.from({ length: 6 }, (_, i) => `src/m${i}.js`);
      const repoDir = mkRepo('S15B-SKEW', Object.fromEntries([...a1Files, 'src/b0.js'].map((f) => [f, 'export const x = 1;\n'])));
      const ownPath = path.join(tmpRoot, 'own-s15b.json');
      fs.writeFileSync(ownPath, JSON.stringify({
        'agent-01': { primary_model: A1_PRIMARY, editable_files: a1Files },
        'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/b0.js'] },
      }), 'utf8');
      const rBlock = runRunner(['init', '--cwd', repoDir, '--task', 'S15B', '--ownership', ownPath], env);
      assert.equal(rBlock.exitCode, 1);
      assert.equal(rBlock.json.status, 'WORKLOAD_IMBALANCED');
      const rAllow = runRunner(['init', '--cwd', repoDir, '--task', 'S15B', '--ownership', ownPath, '--allow-imbalanced'], env);
      assert.equal(rAllow.exitCode, 0, JSON.stringify(rAllow.json));
      assert.equal(rAllow.json.workload.overridden, true);
    }

    // S15c: Direct cross-lane import blocked
    {
      const repoDir = mkRepo('S15C-IMPORT', {
        'src/a1.js': "import { a2 } from './a2.js';\nexport const a1 = () => a2() + 1;\n",
        'src/a2.js': 'export const a2 = () => 2;\n',
      });
      const ownPath = path.join(tmpRoot, 'own-s15c.json');
      fs.writeFileSync(ownPath, JSON.stringify({
        'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
        'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
      }), 'utf8');
      const r = runRunner(['init', '--cwd', repoDir, '--task', 'S15C', '--ownership', ownPath], env);
      assert.equal(r.exitCode, 1);
      assert.equal(r.json.status, 'CROSS_LANE_IMPORT');
      assert.equal(r.json.workload.cross_lane_imports.length, 1);
    }

    // S15d: Balanced light workload succeeds with 180s adaptive timeout
    {
      const repoDir = mkRepo('S15D-BALANCED', {
        'src/a1.js': 'export const a1 = () => 1;\n',
        'src/a2.js': 'export const a2 = () => 2;\n',
        'src/a3.js': 'export const a3 = () => 3;\n',
        'src/a4.js': 'export const a4 = () => 4;\n',
      });
      const ownPath = path.join(tmpRoot, 'own-s15d.json');
      fs.writeFileSync(ownPath, JSON.stringify({
        'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js', 'src/a3.js'] },
        'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js', 'src/a4.js'] },
      }), 'utf8');
      const r = runRunner(['init', '--cwd', repoDir, '--task', 'S15D', '--ownership', ownPath], env);
      assert.equal(r.exitCode, 0, JSON.stringify(r.json));
      assert.equal(r.json.workload.status, 'BALANCED');
      assert.equal(r.json.workload.lanes['agent-01'].share_pct, 50);
      assert.equal(r.json.workload.recommended_timeout_sec, 360);
    }

    console.log('PASS S15: Hybrid Workload Guard (overload, skew+override, cross-lane import, adaptive 360s timeout)');
  }

  // S16: Stall / Inactivity Timeout triggers immediate failover well before wall timeout
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S16-STALL-TIMEOUT');
    t.setScenario({
      'agent-01': [
        { exitCode: 0, sleepMs: 4500 },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 16;\n', stdout: jText('s16_a1_fb', 'recovered from stall') },
      ],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' },
      ],
    });
    const t0 = Date.now();
    const res = runRunner([
      'run', '--cwd', t.repoDir, '--task', 'S16-STALL-TIMEOUT',
      '--timeout-sec', '20', '--stall-timeout-sec', '1', '--retry-delay-ms', '10',
    ], t.env);
    const elapsed = Date.now() - t0;
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    assert.equal(res.json.agents['agent-01'].active_model, 'opencode/big-pickle');
    assert.equal(res.json.agents['agent-01'].last_category, 'STALL_TIMEOUT');
    assert.equal(res.json.agents['agent-01'].failover_count, 1);
    assert.ok(elapsed < 12000, `Expected stall timeout well before 20s wall timeout, got ${elapsed}ms`);
    t.cleanup();
    console.log(`PASS S16: Stall/inactivity timeout failed over cleanly in ${elapsed}ms`);
  }

  // S17: Primary cooldown & --keep-active-model on REWORK
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S17-COOLDOWN');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [
        { exitCode: 1, stderr: 'HTTP 503 Service Unavailable', stdout: jErr('s17_a2', '503') },
        { exitCode: 1, stderr: 'HTTP 503 Service Unavailable', stdout: jErr('s17_a2', '503') },
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n', stdout: jText('s17_a2_fb', 'ok') },
      ],
    });
    const r1 = runRunner(['run', '--cwd', t.repoDir, '--task', 'S17-COOLDOWN', '--retry-delay-ms', '10'], t.env);
    assert.equal(r1.exitCode, 0, JSON.stringify(r1.json));
    assert.equal(r1.json.agents['agent-02'].active_model, 'opencode/big-pickle');

    const findingsFile = path.join(t.taskDir, 'iter-01', 'findings.md');
    fs.mkdirSync(path.dirname(findingsFile), { recursive: true });
    fs.writeFileSync(findingsFile, [
      '# Audit Findings',
      '| ID | Severity | Status | Lane | Lokasi (`file:baris`) | Deskripsi | Bukti / Reproduksi |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-01 | MAJOR | OPEN | agent-02 | `src/a2.js:1` | Wrong return | `node test` returned 2 instead of 9 |',
    ].join('\n'), 'utf8');

    // Default 600s cooldown keeps Big Pickle active
    const evCd = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S17-COOLDOWN', '--decision', 'REWORK', '--agents', 'agent-02', '--open-findings', 'F-01'], t.env);
    assert.equal(evCd.exitCode, 0, JSON.stringify(evCd.json));
    assert.equal(evCd.json.active_models['agent-02'], 'opencode/big-pickle');

    // --keep-active-model overrides cooldown=0 and keeps Big Pickle
    const evKeep = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S17-COOLDOWN', '--decision', 'REWORK', '--agents', 'agent-02', '--open-findings', 'F-01', '--primary-cooldown-sec', '0', '--keep-active-model'], t.env);
    assert.equal(evKeep.exitCode, 0, JSON.stringify(evKeep.json));
    assert.equal(evKeep.json.active_models['agent-02'], 'opencode/big-pickle');

    // cooldown=0 without --keep-active-model resets back to MiMo primary
    const evReset = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S17-COOLDOWN', '--decision', 'REWORK', '--agents', 'agent-02', '--open-findings', 'F-01', '--primary-cooldown-sec', '0'], t.env);
    assert.equal(evReset.exitCode, 0, JSON.stringify(evReset.json));
    assert.equal(evReset.json.active_models['agent-02'], A2_PRIMARY);
    t.cleanup();
    console.log('PASS S17: Primary cooldown & --keep-active-model verified on REWORK');
  }

  // S18: Auto-clean prior integration patch on rework + still block manual user edits (exit 6)
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S18-AUTOCLEAN');
    const writeFinding = (iterNum) => {
      const f = path.join(t.taskDir, `iter-${String(iterNum).padStart(2, '0')}`, 'findings.md');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, [
        '# Audit Findings',
        '| ID | Severity | Status | Lane | Lokasi (`file:baris`) | Deskripsi | Bukti / Reproduksi |',
        '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
        '| F-01 | MAJOR | OPEN | agent-01 | `src/a1.js:1` | Wrong return | `node test` returned old value instead of 99 |',
      ].join('\n'), 'utf8');
    };

    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 10;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 20;\n' }],
    });
    const r1 = runRunner(['run', '--cwd', t.repoDir, '--task', 'S18-AUTOCLEAN', '--retry-delay-ms', '10'], t.env);
    assert.equal(r1.exitCode, 0, JSON.stringify(r1.json));
    assert.ok(r1.json.integration.applied_checksums?.['src/a1.js']);

    // Rework without manual git checkout!
    writeFinding(1);
    assert.equal(runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S18-AUTOCLEAN', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01'], t.env).exitCode, 0);
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 15;\n' }],
    });
    const r2 = runRunner(['run', '--cwd', t.repoDir, '--task', 'S18-AUTOCLEAN', '--agents', 'agent-01', '--retry-delay-ms', '10'], t.env);
    assert.equal(r2.exitCode, 0, JSON.stringify(r2.json));
    assert.equal(r2.json.integration.auto_cleaned_prior_integration, true);
    assert.ok(fs.readFileSync(path.join(t.repoDir, 'src', 'a1.js'), 'utf8').includes('15'));

    // Manual user edit in main workspace must NOT be silently overwritten!
    fs.writeFileSync(path.join(t.repoDir, 'src', 'a1.js'), 'export const a1 = () => 777; // manual user edit\n', 'utf8');
    writeFinding(2);
    assert.equal(runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S18-AUTOCLEAN', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01'], t.env).exitCode, 0);
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 99;\n' }],
    });
    const r3 = runRunner(['run', '--cwd', t.repoDir, '--task', 'S18-AUTOCLEAN', '--agents', 'agent-01', '--retry-delay-ms', '10'], t.env);
    assert.equal(r3.exitCode, 6, JSON.stringify(r3.json));
    assert.equal(r3.json.status, 'INTEGRATION_CONFLICT');
    assert.ok(fs.readFileSync(path.join(t.repoDir, 'src', 'a1.js'), 'utf8').includes('manual user edit'));
    t.cleanup();
    console.log('PASS S18: Auto-clean prior integration patch works safely & preserves manual edits (exit 6)');
  }

  // S19: Worktree node_modules junction/symlink + safe cleanup
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S19-NODE-MODULES');
    const pkgDir = path.join(t.repoDir, 'node_modules', 'fake-pkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'index.mjs'), 'export const MAGIC = 77;\n', 'utf8');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const res = runRunner([
      'run', '--cwd', t.repoDir, '--task', 'S19-NODE-MODULES',
      '--integration-cmd', 'node -e "import(\'./node_modules/fake-pkg/index.mjs\').then(m=>{if(m.MAGIC!==77)process.exit(1);})"',
      '--retry-delay-ms', '10',
    ], t.env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    t.cleanup();
    const pkgFile = path.join(pkgDir, 'index.mjs');
    assert.ok(fs.existsSync(pkgFile), 'Original repo node_modules must NEVER be deleted by cleanup-worktrees');
    assert.ok(fs.readFileSync(pkgFile, 'utf8').includes('77'));
    console.log('PASS S19: Worktree node_modules linked cleanly & preserved after cleanup-worktrees');
  }

  // S20: Per-lane self-test gate (quality failure != fallback)
  {
    const tFail = setupSwarm(tmpRoot, mockBin, 'S20A-SELFTEST-FAIL');
    tFail.setScenario({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 2;\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 3;\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 4;\n' },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const rFail = runRunner([
      'run', '--cwd', tFail.repoDir, '--task', 'S20A-SELFTEST-FAIL',
      '--lane-cmd-a1', 'node -e "process.exit(1)"',
      '--retry-delay-ms', '10',
    ], tFail.env);
    assert.equal(rFail.exitCode, 1, JSON.stringify(rFail.json));
    assert.equal(rFail.json.agents['agent-01'].status, 'SELF_TEST_FAILED');
    assert.equal(rFail.json.agents['agent-01'].used_fallback, false, 'Self-test failure must NOT trigger model fallback');
    assert.equal(rFail.json.agents['agent-01'].repair_exhausted, true);
    assert.equal(rFail.json.agents['agent-01'].repair_count, 3);
    assert.ok(fs.existsSync(path.join(tFail.taskDir, 'agent-01', 'iter-01', 'self-test.log')));
    tFail.cleanup();

    const tPass = setupSwarm(tmpRoot, mockBin, 'S20B-SELFTEST-PASS');
    tPass.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 55;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const rPass = runRunner([
      'run', '--cwd', tPass.repoDir, '--task', 'S20B-SELFTEST-PASS',
      '--lane-cmd-a1', 'node -e "import(\'./src/a1.js\').then(m=>{if(m.a1()!==55)process.exit(1);})"',
      '--retry-delay-ms', '10',
    ], tPass.env);
    assert.equal(rPass.exitCode, 0, JSON.stringify(rPass.json));
    assert.equal(rPass.json.agents['agent-01'].self_test.passed, true);
    tPass.cleanup();
    console.log('PASS S20: Per-lane self-test gate blocks failing lane without fallback & passes clean lane');
  }

  // S21: Alignment guards (exact frozen_files, primary readiness vs fallback UNAVAILABLE, integration failure contract, independent verify for PASS)
  {
    // S21a: frozen_files rejects directories and wildcards
    const rRepo = path.join(tmpRoot, 'repo-S21A');
    fs.mkdirSync(rRepo, { recursive: true });
    initGitRepo(rRepo);
    const ownPath = path.join(tmpRoot, 'own-s21a.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    }), 'utf8');
    const rDirFrozen = runRunner(['init', '--cwd', rRepo, '--task', 'S21A-DIR', '--ownership', ownPath, '--frozen-files', 'tests/'], { OPENCODE_BIN: mockBin });
    assert.equal(rDirFrozen.exitCode, 1);
    assert.equal(rDirFrozen.json.status, 'INVALID_FROZEN_FILES');
    const rWildFrozen = runRunner(['init', '--cwd', rRepo, '--task', 'S21A-WILD', '--ownership', ownPath, '--frozen-files', 'src/*.js'], { OPENCODE_BIN: mockBin });
    assert.equal(rWildFrozen.exitCode, 1);
    assert.equal(rWildFrozen.json.status, 'INVALID_FROZEN_FILES');

    // S21b: doctor requires BOTH primaries (not just 2 fallback models), allows all 9 fallbacks UNAVAILABLE
    const docMissingPrimary = runRunner(['doctor', '--cwd', rRepo, '--skip-ollama'], {
      OPENCODE_BIN: mockBin,
      MOCK_MODELS: JSON.stringify([A1_PRIMARY, 'opencode/big-pickle', 'opencode/mimo-v2.6-flash-free']),
    });
    assert.equal(docMissingPrimary.exitCode, 127);
    assert.equal(docMissingPrimary.json.primaries_ready, false);
    assert.equal(docMissingPrimary.json.dual_lane_ready, false);

    const docPrimariesOnly = runRunner(['doctor', '--cwd', rRepo, '--skip-ollama'], {
      OPENCODE_BIN: mockBin,
      MOCK_MODELS: JSON.stringify([A1_PRIMARY, A2_PRIMARY]),
    });
    assert.equal(docPrimariesOnly.exitCode, 0, JSON.stringify(docPrimariesOnly.json));
    assert.equal(docPrimariesOnly.json.primaries_ready, true);
    assert.equal(docPrimariesOnly.json.dual_lane_ready, true);
    assert.equal(docPrimariesOnly.json.fallback_queue_unavailable_count, 9);

    const docNonGit = runRunner(['doctor', '--cwd', tmpRoot, '--skip-ollama'], {
      OPENCODE_BIN: mockBin,
      MOCK_MODELS: JSON.stringify([A1_PRIMARY, A2_PRIMARY]),
    });
    assert.equal(docNonGit.exitCode, 127);
    assert.equal(docNonGit.json.git_repo, false);
    assert.equal(docNonGit.json.ready, false);

    // S21c: integration failure carries explicit 3B decision contract & never triggers model fallback
    const tInt = setupSwarm(tmpRoot, mockBin, 'S21C-INT-FAIL');
    tInt.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const rIntFail = runRunner([
      'run', '--cwd', tInt.repoDir, '--task', 'S21C-INT-FAIL',
      '--integration-cmd', 'node -e "process.exit(1)"',
      '--retry-delay-ms', '10',
    ], tInt.env);
    assert.equal(rIntFail.exitCode, 1);
    assert.equal(rIntFail.json.integration.status, 'INTEGRATION_TEST_FAILED');
    assert.equal(rIntFail.json.integration.next_action, 'ESCALATE_TO_DECISION_3B');
    assert.equal(rIntFail.json.integration.trigger_model_fallback, false);
    assert.equal(rIntFail.json.agents['agent-01'].used_fallback, false);
    assert.equal(rIntFail.json.agents['agent-02'].used_fallback, false);
    tInt.cleanup();

    // S21d: PASS requires independent `verify` run for current iteration (manual test.log is rejected!)
    const tPass = setupSwarm(tmpRoot, mockBin, 'S21D-PASS-VERIFY');
    tPass.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    assert.equal(runRunner(['run', '--cwd', tPass.repoDir, '--task', 'S21D-PASS-VERIFY', '--retry-delay-ms', '10'], tPass.env).exitCode, 0);
    const fakeLog = path.join(tPass.taskDir, 'iter-01', 'test.log');
    fs.mkdirSync(path.dirname(fakeLog), { recursive: true });
    fs.writeFileSync(fakeLog, 'manual fake pass\n', 'utf8');
    const rNoVerify = runRunner(['eval-update', '--cwd', tPass.repoDir, '--task', 'S21D-PASS-VERIFY', '--decision', 'PASS'], tPass.env);
    assert.equal(rNoVerify.exitCode, 1);
    assert.equal(rNoVerify.json.status, 'VERIFY_REQUIRED');
    const vOk = runRunner(['verify', '--cwd', tPass.repoDir, '--task', 'S21D-PASS-VERIFY', '--cmd', 'node -e "process.exit(0)"'], tPass.env);
    assert.equal(vOk.exitCode, 0);
    const rNoReport = runRunner(['eval-update', '--cwd', tPass.repoDir, '--task', 'S21D-PASS-VERIFY', '--decision', 'PASS'], tPass.env);
    assert.equal(rNoReport.exitCode, 1);
    assert.equal(rNoReport.json.status, 'MISSING_AUDIT_REPORT');
    const rpt = path.join(tPass.taskDir, 'iter-01', 'audit-report.md');
    fs.mkdirSync(path.dirname(rpt), { recursive: true });
    fs.writeFileSync(rpt, '# Audit Report iter-01\nIndependent audit passed with zero findings.\n', 'utf8');
    const rNoAuditCheck = runRunner(['eval-update', '--cwd', tPass.repoDir, '--task', 'S21D-PASS-VERIFY', '--decision', 'PASS'], tPass.env);
    assert.equal(rNoAuditCheck.exitCode, 1);
    assert.equal(rNoAuditCheck.json.status, 'AUDIT_CHECK_REQUIRED');
    const rNoFindings = runRunner(['audit-check', '--cwd', tPass.repoDir, '--task', 'S21D-PASS-VERIFY'], tPass.env);
    assert.equal(rNoFindings.exitCode, 1);
    assert.equal(rNoFindings.json.status, 'AUDIT_INVALID_RETRY');
    fs.writeFileSync(path.join(tPass.taskDir, 'iter-01', 'findings.md'), '# Audit Findings iter-01\n| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |\n| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n', 'utf8');
    assert.equal(runRunner(['audit-check', '--cwd', tPass.repoDir, '--task', 'S21D-PASS-VERIFY'], tPass.env).exitCode, 0);
    const rPassOk = runRunner(['eval-update', '--cwd', tPass.repoDir, '--task', 'S21D-PASS-VERIFY', '--decision', 'PASS'], tPass.env);
    assert.equal(rPassOk.exitCode, 0, JSON.stringify(rPassOk.json));
    assert.equal(rPassOk.json.human_approval_required, true);
    assert.equal(rPassOk.json.final_decision_owner, 'USER');
    tPass.cleanup();

    console.log('PASS S21: Exact frozen_files, primary readiness vs UNAVAILABLE queue, integration failure 3B contract, independent verify required for PASS');
  }

  // S22: Fase 1A Mature Plan Quality Gate (`plan-check`)
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S22-PLAN-CHECK');
    // 1. Minimal scaffold plan fails plan-check
    const rMin = runRunner(['plan-check', '--cwd', t.repoDir, '--task', 'S22-PLAN-CHECK'], t.env);
    assert.equal(rMin.exitCode, 1);
    assert.equal(rMin.json.status, 'INCOMPLETE_PLAN');

    // 2. Placeholder text fails plan-check
    const matureSpec = (objLine) => [
      '# Task Specification: S22-PLAN-CHECK',
      '## Objective',
      objLine,
      '## Architecture & Data Flow',
      'Module `src/a1.js` produces numeric state and `src/a2.js` consumes the shared frozen contract `src/contract.js` with zero direct cross-lane imports.',
      '## Skeletal Foundation Blueprint',
      'Stub exports in `src/a1.js` and `src/a2.js` with frozen contract in `src/contract.js` and integration check command.',
      '## Scope Control',
      '### Frozen Files',
      '- `src/contract.js`',
      '## Risks & Edge Cases',
      '- Invalid input handling returns deterministic error instead of crashing.',
      '- Concurrent writes are serialized via per-lane and root locks.',
      '## Acceptance Criteria',
      '- [ ] **AC-1:** `src/a1.js` returns expected value per `src/contract.js`.',
      '- [ ] **AC-2:** `src/a2.js` handles edge cases cleanly.',
      '## Verification Commands',
      '- `node --test`',
    ].join('\n');
    fs.writeFileSync(path.join(t.taskDir, 'spec.md'), matureSpec('<Ringkasan tujuan 1-3 kalimat>'), 'utf8');
    fs.writeFileSync(path.join(t.taskDir, 'interfaces.md'), '# Shared Interfaces\n## Data Models\nContract constant `CONTRACT` exported from `src/contract.js` as numeric version token.\n', 'utf8');
    fs.writeFileSync(path.join(t.taskDir, 'agent-01', 'handoff.md'), '# Handoff agent-01\nImplement `src/a1.js` strictly adhering to `src/contract.js`. Run self-test before reporting.\n', 'utf8');
    fs.writeFileSync(path.join(t.taskDir, 'agent-02', 'handoff.md'), '# Handoff agent-02\nImplement `src/a2.js` strictly adhering to `src/contract.js`. Run self-test before reporting.\n', 'utf8');
    const rPlaceholder = runRunner(['plan-check', '--cwd', t.repoDir, '--task', 'S22-PLAN-CHECK'], t.env);
    assert.equal(rPlaceholder.exitCode, 1);
    assert.equal(rPlaceholder.json.status, 'INCOMPLETE_PLAN');

    // 3. Complete mature plan passes plan-check
    fs.writeFileSync(path.join(t.taskDir, 'spec.md'), matureSpec('Deliver deterministic contract-compliant modules `a1` and `a2` in parallel isolated worktrees.'), 'utf8');
    const rOk = runRunner(['plan-check', '--cwd', t.repoDir, '--task', 'S22-PLAN-CHECK'], t.env);
    assert.equal(rOk.exitCode, 0, JSON.stringify(rOk.json));
    assert.equal(rOk.json.plan_quality, 'READY');
    t.cleanup();
    console.log('PASS S22: Fase 1A mature plan quality gate (`plan-check`) rejects thin/placeholder plans and approves complete specs');
  }

  // S23: Dynamic Intra-Lane Sub-Batch Pacing (4 files -> 2+2, SAME iteration, 0 rework, session + progress continuity)
  {
    const repoDir = path.join(tmpRoot, 'repo-S23-BATCH-AUTO');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'src', 'a1_b.js'), 'export const a1b = () => 0;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'a2_b.js'), 'export const a2b = () => 0;\n', 'utf8');
    spawnSync('git', ['add', '.'], { cwd: repoDir, shell: false });
    spawnSync('git', ['commit', '-m', 'chore: add extra files for batching'], { cwd: repoDir, shell: false });

    const scenarioFile = path.join(tmpRoot, 'scen-S23.json');
    const eventsFile = path.join(tmpRoot, 'ev-S23.jsonl');
    const env = { OPENCODE_BIN: mockBin, MOCK_SCENARIO_FILE: scenarioFile, MOCK_EVENTS_FILE: eventsFile };
    const ownPath = path.join(tmpRoot, 'own-S23.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js', 'src/a1_b.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js', 'src/a2_b.js'] },
    }, null, 2), 'utf8');
    const initRes = runRunner([
      'init', '--cwd', repoDir, '--task', 'S23-BATCH-AUTO',
      '--ownership', ownPath, '--frozen-files', 'src/contract.js',
    ], env);
    assert.equal(initRes.exitCode, 0, JSON.stringify(initRes.json));
    const taskDir = path.join(repoDir, '.duo-loop', 'S23-BATCH-AUTO');
    fs.writeFileSync(path.join(taskDir, 'spec.md'), '# Spec S23\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff A1\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-02', 'handoff.md'), '# Handoff A2\n', 'utf8');

    fs.writeFileSync(scenarioFile, JSON.stringify({
      'agent-01': [
        { sleepMs: 120, exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n', stdout: jText('ses_a1_b1', 'batch 1 done') },
        { sleepMs: 120, exitCode: 0, editFile: 'src/a1_b.js', editContent: 'export const a1b = () => 10;\n', stdout: jText('ses_a1_b1', 'batch 2 done') },
      ],
      'agent-02': [
        { sleepMs: 120, exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n', stdout: jText('ses_a2_b1', 'batch 1 done') },
        { sleepMs: 120, exitCode: 0, editFile: 'src/a2_b.js', editContent: 'export const a2b = () => 20;\n', stdout: jText('ses_a2_b1', 'batch 2 done') },
      ],
    }, null, 2), 'utf8');

    const res = runRunner([
      'run', '--cwd', repoDir, '--task', 'S23-BATCH-AUTO',
      '--integration-cmd', 'node -e "Promise.all([import(\'./src/a1.js\'),import(\'./src/a1_b.js\'),import(\'./src/a2.js\'),import(\'./src/a2_b.js\')]).then(([a,b,c,d])=>{if(a.a1()+b.a1b()+c.a2()+d.a2b()!==33) process.exit(1);})"',
      '--retry-delay-ms', '10',
    ], env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    assert.equal(res.json.iteration, 1, 'All sub-batches must run within a SINGLE iteration');
    const st = JSON.parse(fs.readFileSync(path.join(taskDir, 'state.json'), 'utf8'));
    assert.equal(st.iteration, 1);
    assert.equal(st.rework_count, 0, 'Sub-batches must NOT increment rework_count');
    assert.equal(res.json.agents['agent-01'].total_batches, 2);
    assert.equal(res.json.agents['agent-01'].completed_batches, 2);
    assert.equal(res.json.agents['agent-02'].total_batches, 2);
    assert.equal(res.json.agents['agent-02'].completed_batches, 2);

    const evs = readEvents(eventsFile).filter((e) => e.phase === 'start');
    const a1Calls = evs.filter((e) => e.lane === 'agent-01');
    const a2Calls = evs.filter((e) => e.lane === 'agent-02');
    assert.equal(a1Calls.length, 2, 'agent-01 must pace 2 files into 2 sequential sub-batch calls');
    assert.equal(a2Calls.length, 2, 'agent-02 must pace 2 files into 2 sequential sub-batch calls');
    assert.equal(a1Calls[1].session, 'ses_a1_b1', 'Batch 2 must carry forward session_id from Batch 1');
    assert.equal(a2Calls[1].session, 'ses_a2_b1', 'Batch 2 must carry forward session_id from Batch 1');
    assert.ok(fs.existsSync(path.join(taskDir, 'agent-01', 'iter-01', 'batch-progress.md')));
    assert.ok(fs.existsSync(path.join(taskDir, 'agent-02', 'iter-01', 'batch-progress.md')));
    runRunner(['cleanup-worktrees', '--cwd', repoDir, '--task', 'S23-BATCH-AUTO', '--delete-branches'], env);
    console.log('PASS S23: Auto sub-batch pacing splits 2+2 within 1 iteration, 0 rework, keeps --session & batch-progress.md');
  }

  // S24: Dynamic uneven count (3 files A1, 7 files A2 -> 2 & 3 batches), mid-batch failover, & --resume skips DONE batch
  {
    const repoDir = path.join(tmpRoot, 'repo-S24-BATCH-DYN');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    const a1Files = ['src/a1.js', 'src/a1_2.js', 'src/a1_3.js'];
    const a2Files = ['src/a2.js', 'src/a2_2.js', 'src/a2_3.js', 'src/a2_4.js', 'src/a2_5.js', 'src/a2_6.js', 'src/a2_7.js'];
    for (const f of [...a1Files, ...a2Files]) {
      if (!fs.existsSync(path.join(repoDir, f))) {
        fs.writeFileSync(path.join(repoDir, f), 'export const v = 0;\n', 'utf8');
      }
    }
    spawnSync('git', ['add', '.'], { cwd: repoDir, shell: false });
    spawnSync('git', ['commit', '-m', 'chore: dynamic uneven files'], { cwd: repoDir, shell: false });

    const scenarioFile = path.join(tmpRoot, 'scen-S24.json');
    const eventsFile = path.join(tmpRoot, 'ev-S24.jsonl');
    const env = { OPENCODE_BIN: mockBin, MOCK_SCENARIO_FILE: scenarioFile, MOCK_EVENTS_FILE: eventsFile };
    const ownPath = path.join(tmpRoot, 'own-S24.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      'agent-01': {
        primary_model: A1_PRIMARY,
        editable_files: a1Files,
        batches: [
          { id: 'b1', label: 'Batch 1', editable_files: ['src/a1.js'] },
          { id: 'b2', label: 'Batch 2', editable_files: ['src/a1_2.js', 'src/a1_3.js'] },
        ],
      },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: a2Files },
    }, null, 2), 'utf8');
    const initRes = runRunner([
      'init', '--cwd', repoDir, '--task', 'S24-BATCH-DYN',
      '--ownership', ownPath, '--frozen-files', 'src/contract.js', '--allow-imbalanced',
    ], env);
    assert.equal(initRes.exitCode, 0, JSON.stringify(initRes.json));
    const taskDir = path.join(repoDir, '.duo-loop', 'S24-BATCH-DYN');
    fs.writeFileSync(path.join(taskDir, 'spec.md'), '# Spec S24\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff A1\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-02', 'handoff.md'), '# Handoff A2\n', 'utf8');

    // Run 1: A1 finishes b1, then fails b2 with HTTP 404 -> fallback completes b2 (preserving b1!).
    // A2 (7 files -> 3 dynamic batches: ceil(7/3)=3) completes b1, crashes non-op on b2.
    fs.writeFileSync(scenarioFile, JSON.stringify({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = 1;\n', stdout: jText('s24_a1', 'b1 ok') },
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s24_a1', '404 on b2') },
        { exitCode: 0, editFile: 'src/a1_2.js', editContent: 'export const v = 2;\n', stdout: jText('s24_a1_fb', 'b2 fb ok') },
      ],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = 1;\n', stdout: jText('s24_a2', 'a2 b1 ok') },
        { exitCode: 1, stderr: 'SyntaxError: simulated mid-batch crash', stdout: jErr('s24_a2', 'crash b2') },
      ],
    }, null, 2), 'utf8');
    const r1 = runRunner(['run', '--cwd', repoDir, '--task', 'S24-BATCH-DYN', '--retry-delay-ms', '10'], env);
    assert.equal(r1.exitCode, 1);
    assert.equal(r1.json.agents['agent-01'].status, 'READY', 'A1 should finish b1 + failover b2 to READY');
    assert.equal(r1.json.agents['agent-01'].batch_source, 'explicit');
    assert.equal(r1.json.agents['agent-02'].total_batches, 3, '7 files auto-splits dynamically into 3 batches (ceil(7/3))');
    assert.equal(r1.json.agents['agent-02'].completed_batches, 1);
    assert.ok(fs.existsSync(path.join(taskDir, 'agent-01', 'iter-01', 'batches', 'b2', 'recovery.md')));

    // Run 2 (--resume): A1 skipped completely, A2 skips DONE batch-01 and runs only batch-02 + batch-03!
    if (fs.existsSync(eventsFile)) fs.unlinkSync(eventsFile);
    fs.writeFileSync(scenarioFile, JSON.stringify({
      'agent-01': [{ exitCode: 1, stderr: 'SHOULD NOT RUN' }],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2_2.js', editContent: 'export const v = 22;\n', stdout: jText('s24_a2', 'a2 b2 ok') },
        { exitCode: 0, editFile: 'src/a2_5.js', editContent: 'export const v = 55;\n', stdout: jText('s24_a2', 'a2 b3 ok') },
      ],
    }, null, 2), 'utf8');
    const r2 = runRunner(['run', '--cwd', repoDir, '--task', 'S24-BATCH-DYN', '--resume', '--retry-delay-ms', '10'], env);
    assert.equal(r2.exitCode, 0, JSON.stringify(r2.json));
    assert.equal(r2.json.iteration, 1, 'Resume across batches stays in SAME iteration 1');
    const evs2 = readEvents(eventsFile).filter((e) => e.phase === 'start');
    assert.equal(evs2.filter((e) => e.lane === 'agent-01').length, 0, 'READY A1 must be skipped on --resume');
    assert.equal(evs2.filter((e) => e.lane === 'agent-02').length, 2, 'A2 must skip DONE batch-01 and run only 2 remaining batches');
    assert.ok(fs.readFileSync(path.join(repoDir, 'src', 'a1.js'), 'utf8').includes('1'), 'A1 Batch 1 edit preserved across failover');
    assert.ok(fs.readFileSync(path.join(repoDir, 'src', 'a2.js'), 'utf8').includes('1'), 'A2 Batch 1 edit preserved across resume');
    runRunner(['cleanup-worktrees', '--cwd', repoDir, '--task', 'S24-BATCH-DYN', '--delete-branches'], env);
    console.log('PASS S24: Dynamic 3/7-file batching, explicit batches, mid-batch failover, & --resume skipping DONE batches');
  }

  // S25: --batch-mode off disables intra-lane sub-batching (1 call per lane)
  {
    const repoDir = path.join(tmpRoot, 'repo-S25-BATCH-OFF');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'src', 'a1_b.js'), 'export const b = 0;\n', 'utf8');
    spawnSync('git', ['add', '.'], { cwd: repoDir, shell: false });
    spawnSync('git', ['commit', '-m', 'chore: extra file'], { cwd: repoDir, shell: false });
    const scenarioFile = path.join(tmpRoot, 'scen-S25.json');
    const eventsFile = path.join(tmpRoot, 'ev-S25.jsonl');
    const env = { OPENCODE_BIN: mockBin, MOCK_SCENARIO_FILE: scenarioFile, MOCK_EVENTS_FILE: eventsFile };
    const ownPath = path.join(tmpRoot, 'own-S25.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js', 'src/a1_b.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    }, null, 2), 'utf8');
    runRunner(['init', '--cwd', repoDir, '--task', 'S25-BATCH-OFF', '--ownership', ownPath, '--frozen-files', 'src/contract.js'], env);
    const taskDir = path.join(repoDir, '.duo-loop', 'S25-BATCH-OFF');
    fs.writeFileSync(path.join(taskDir, 'spec.md'), '# Spec S25\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff A1\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-02', 'handoff.md'), '# Handoff A2\n', 'utf8');
    fs.writeFileSync(scenarioFile, JSON.stringify({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    }, null, 2), 'utf8');
    const res = runRunner(['run', '--cwd', repoDir, '--task', 'S25-BATCH-OFF', '--batch-mode', 'off', '--retry-delay-ms', '10'], env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    assert.equal(res.json.agents['agent-01'].total_batches, 1);
    assert.equal(readEvents(eventsFile).filter((e) => e.phase === 'start' && e.lane === 'agent-01').length, 1);
    runRunner(['cleanup-worktrees', '--cwd', repoDir, '--task', 'S25-BATCH-OFF', '--delete-branches'], env);
    console.log('PASS S25: --batch-mode off runs single-shot per lane');
  }

  // S26: Shift-Left Post-Batch Syntax/JSON Gate catches broken Batch 1 immediately (no fallback, Batch 2 skipped)
  {
    const repoDir = path.join(tmpRoot, 'repo-S26-SL-SYNTAX');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'src', 'a1_b.js'), 'export const a1b = () => 0;\n', 'utf8');
    spawnSync('git', ['add', '.'], { cwd: repoDir, shell: false });
    spawnSync('git', ['commit', '-m', 'chore: extra file'], { cwd: repoDir, shell: false });
    const scenarioFile = path.join(tmpRoot, 'scen-S26.json');
    const eventsFile = path.join(tmpRoot, 'ev-S26.jsonl');
    const env = { OPENCODE_BIN: mockBin, MOCK_SCENARIO_FILE: scenarioFile, MOCK_EVENTS_FILE: eventsFile };
    const ownPath = path.join(tmpRoot, 'own-S26.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js', 'src/a1_b.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    }, null, 2), 'utf8');
    runRunner(['init', '--cwd', repoDir, '--task', 'S26-SL-SYNTAX', '--ownership', ownPath, '--frozen-files', 'src/contract.js'], env);
    const taskDir = path.join(repoDir, '.duo-loop', 'S26-SL-SYNTAX');
    fs.writeFileSync(path.join(taskDir, 'spec.md'), '# Spec S26\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff A1\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-02', 'handoff.md'), '# Handoff A2\n', 'utf8');
    fs.writeFileSync(scenarioFile, JSON.stringify({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const broken = (; // attempt 1\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const broken = (; // attempt 2\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const broken = (; // attempt 3\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const broken = (; // attempt 4\n' },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    }, null, 2), 'utf8');
    const res = runRunner(['run', '--cwd', repoDir, '--task', 'S26-SL-SYNTAX', '--retry-delay-ms', '10'], env);
    assert.equal(res.exitCode, 1, JSON.stringify(res.json));
    assert.equal(res.json.agents['agent-01'].status, 'SYNTAX_ERROR');
    assert.equal(res.json.agents['agent-01'].used_fallback, false, 'Syntax error must NOT trigger model fallback');
    assert.equal(res.json.agents['agent-01'].repair_exhausted, true);
    assert.equal(res.json.agents['agent-01'].repair_count, 3);
    assert.equal(res.json.agents['agent-01'].batch_plan[1].status, 'PENDING', 'Batch 2 must NOT run when Batch 1 exhausts repairs');
    assert.equal(readEvents(eventsFile).filter((e) => e.phase === 'start' && e.lane === 'agent-01').length, 4, 'Expected 1 initial + 3 repairs on Batch 1');
    runRunner(['cleanup-worktrees', '--cwd', repoDir, '--task', 'S26-SL-SYNTAX', '--delete-branches'], env);
    console.log('PASS S26: Shift-left post-batch syntax gate runs repair=3 without fallback and stops before Batch 2');
  }

  // S27: Shift-Left Post-Batch Cross-Lane Import Gate catches runtime import added during Fase 2
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S27-SL-CROSS');
    t.setScenario({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: "import { a2 } from './a2.js';\nexport const a1 = () => a2() + 1;\n" },
        { exitCode: 0, editFile: 'src/a1.js', editContent: "import { a2 } from './a2.js';\nexport const a1 = () => a2() + 2;\n" },
        { exitCode: 0, editFile: 'src/a1.js', editContent: "import { a2 } from './a2.js';\nexport const a1 = () => a2() + 3;\n" },
        { exitCode: 0, editFile: 'src/a1.js', editContent: "import { a2 } from './a2.js';\nexport const a1 = () => a2() + 4;\n" },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S27-SL-CROSS', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 1, JSON.stringify(res.json));
    assert.equal(res.json.agents['agent-01'].status, 'CROSS_LANE_IMPORT');
    assert.equal(res.json.agents['agent-01'].used_fallback, false, 'Cross-lane import must NOT trigger model fallback');
    assert.equal(res.json.agents['agent-01'].repair_exhausted, true);
    assert.equal(res.json.agents['agent-01'].repair_count, 3);
    t.cleanup();
    console.log('PASS S27: Shift-left post-batch cross-lane import gate runs repair=3 without fallback');
  }

  // S28: Shift-Left --baseline-cmd on init & --strict-plan enforced automatically before run
  {
    const repoDir = path.join(tmpRoot, 'repo-S28-SL-INIT');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    const ownPath = path.join(tmpRoot, 'own-S28.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    }, null, 2), 'utf8');
    const scenarioFile = path.join(tmpRoot, 'scen-S28.json');
    const eventsFile = path.join(tmpRoot, 'ev-S28.jsonl');
    const env = { OPENCODE_BIN: mockBin, MOCK_SCENARIO_FILE: scenarioFile, MOCK_EVENTS_FILE: eventsFile };

    const rBadBase = runRunner([
      'init', '--cwd', repoDir, '--task', 'S28-SL-INIT',
      '--ownership', ownPath, '--frozen-files', 'src/contract.js',
      '--baseline-cmd', 'node -e "process.exit(1)"',
    ], env);
    assert.equal(rBadBase.exitCode, 1);
    assert.equal(rBadBase.json.status, 'BASELINE_CHECK_FAILED');

    const taskDir = path.join(repoDir, '.duo-loop', 'S28-SL-INIT');
    fs.mkdirSync(path.join(taskDir, 'agent-01'), { recursive: true });
    fs.mkdirSync(path.join(taskDir, 'agent-02'), { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'spec.md'), [
      '# Task Specification: S28-SL-INIT',
      '## Objective',
      'Deliver deterministic modules a1 and a2 anchored to frozen contract.',
      '## Architecture & Data Flow',
      'Modules `src/a1.js` and `src/a2.js` depend solely on `src/contract.js`.',
      '## Skeletal Foundation Blueprint',
      'Stubs exported in `src/a1.js`, `src/a2.js`, and frozen `src/contract.js`.',
      '## Scope Control',
      '### Frozen Files',
      '- `src/contract.js`',
      '## Risks & Edge Cases',
      '- Reject malformed input and isolate worktree writes cleanly.',
      '## Acceptance Criteria',
      '- [ ] **AC-1:** `src/a1.js` passes unit checks.',
      '- [ ] **AC-2:** `src/a2.js` passes unit checks.',
      '## Verification Commands',
      '- `node --version`',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(taskDir, 'interfaces.md'), '# Shared Interfaces\nBoth lanes read `CONTRACT` from `src/contract.js` without direct cross-lane imports.\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff A1\nImplement `src/a1.js` per `src/contract.js` and run self-test.\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-02', 'handoff.md'), '# Handoff A2\nImplement `src/a2.js` per `src/contract.js` and run self-test.\n', 'utf8');

    const rInitOk = runRunner([
      'init', '--cwd', repoDir, '--task', 'S28-SL-INIT',
      '--ownership', ownPath, '--frozen-files', 'src/contract.js',
      '--baseline-cmd', 'node -e "process.exit(0)"', '--strict-plan', '--overwrite',
    ], env);
    assert.equal(rInitOk.exitCode, 0, JSON.stringify(rInitOk.json));

    // Break spec.md with placeholder before `run` -> must block BEFORE spawning OpenCode!
    fs.writeFileSync(path.join(taskDir, 'spec.md'), '# Spec\nTBD\n', 'utf8');
    fs.writeFileSync(scenarioFile, JSON.stringify({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = 2;\n' }],
    }, null, 2), 'utf8');
    const rBlocked = runRunner(['run', '--cwd', repoDir, '--task', 'S28-SL-INIT', '--retry-delay-ms', '10'], env);
    assert.equal(rBlocked.exitCode, 1);
    assert.equal(rBlocked.json.status, 'INCOMPLETE_PLAN');
    assert.equal(fs.existsSync(eventsFile), false, 'OpenCode CLI must NOT spawn when shift-left pre-run plan gate fails');
    console.log('PASS S28: Shift-left --baseline-cmd & --strict-plan block bad foundation/plans before OpenCode spawns');
  }

  // S29: Security hardening — assertSafeChildPath rejects traversal & bounded import scanner avoids cross-statement match
  {
    const secDir = makeTempDir('duo-s29-');
    fs.mkdirSync(path.join(secDir, 'src'), { recursive: true });
    assert.equal(assertSafeChildPath(secDir, 'src/ok.js').ok, true);
    assert.equal(assertSafeChildPath(secDir, '../escape.js').ok, false);
    assert.equal(assertSafeChildPath(secDir, '.').ok, false);
    assert.equal(assertSafeChildPath(secDir, path.join(secDir, 'src/ok.js')).ok, false);

    // Must not falsely span across an unrelated `export function` block to match a later `from './a2.js'` string in text.
    fs.writeFileSync(
      path.join(secDir, 'src/a1.js'),
      [
        'export function helper() { return 1; }',
        'const note = "not an import from \'./a2.js\'";',
        'export const a1 = helper() + note.length;',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(secDir, 'src/a2.js'), 'export const a2 = 2;\n', 'utf8');
    const own = {
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    };
    const falseHits = detectCrossLaneImports(secDir, own);
    assert.equal(falseHits.length, 0, `Unexpected false-positive cross-lane hit: ${JSON.stringify(falseHits)}`);

    // Real multiline type import MUST still be detected.
    fs.writeFileSync(
      path.join(secDir, 'src/a1.js'),
      "import {\n  a2,\n} from './a2.js';\nexport const out = a2;\n",
      'utf8'
    );
    const realHits = detectCrossLaneImports(secDir, own);
    assert.equal(realHits.length, 1);
    assert.equal(realHits[0].to_file, 'src/a2.js');
    fs.rmSync(secDir, { recursive: true, force: true });
    console.log('PASS S29: assertSafeChildPath rejects traversal & bounded import scanner has zero false positives');
  }

  // S30: v3.0 — repair recovery, batch checkpoint commit, 404 checkpoint reset, & model_switch=3 cap
  {
    // S30a: Syntax error on call 1 -> repaired on call 2 (same model, no fallback) -> checkpoint committed
    const tRep = setupSwarm(tmpRoot, mockBin, 'S30A-REPAIR-OK');
    tRep.setScenario({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const broken = (;\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 30;\n' },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const rRep = runRunner(['run', '--cwd', tRep.repoDir, '--task', 'S30A-REPAIR-OK', '--retry-delay-ms', '10'], tRep.env);
    assert.equal(rRep.exitCode, 0, JSON.stringify(rRep.json));
    assert.equal(rRep.json.agents['agent-01'].repair_count, 1);
    assert.equal(rRep.json.agents['agent-01'].used_fallback, false);
    const baseSha = JSON.parse(fs.readFileSync(path.join(tRep.taskDir, 'state.json'), 'utf8')).foundation_commit;
    assert.notEqual(rRep.json.agents['agent-01'].last_checkpoint_sha, baseSha, 'Batch checkpoint commit must advance HEAD SHA');
    tRep.cleanup();

    // S30b: 404 resets uncommitted dirty edit to lastCheckpointSha, saves failed patch, & caps model_switch at 3/batch (exit 43)
    const tSw = setupSwarm(tmpRoot, mockBin, 'S30B-RESET-AND-CAP');
    tSw.setScenario({
      'agent-01': [
        { exitCode: 1, editFile: 'src/a1.js', editContent: '// dirty-from-404\n', stderr: 'HTTP 404 model not found', stdout: jErr('s30_1', '404') },
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s30_2', '404') },
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s30_3', '404') },
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s30_4', '404') },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const rSw = runRunner(['run', '--cwd', tSw.repoDir, '--task', 'S30B-RESET-AND-CAP', '--retry-delay-ms', '10'], tSw.env);
    assert.equal(rSw.exitCode, 43, JSON.stringify(rSw.json));
    assert.equal(rSw.json.agents['agent-01'].status, 'MODEL_SWITCH_LIMIT_REACHED');
    assert.equal(rSw.json.agents['agent-01'].failover_count, 3);
    assert.ok(rSw.json.agents['agent-01'].checkpoint_resets >= 1);
    const a1Wt = rSw.json.agents['agent-01'].worktree_dir;
    const resetBody = fs.readFileSync(path.join(a1Wt, 'src', 'a1.js'), 'utf8');
    assert.ok(!resetBody.includes('dirty-from-404'), '404 must reset dirty uncommitted edit back to checkpoint');
    assert.ok(fs.existsSync(path.join(tSw.taskDir, 'agent-01', 'iter-01', 'failed-attempt-1.patch')));
    tSw.cleanup();
    console.log('PASS S30: v3.0 repair recovery, checkpoint commit, 404 reset + patch archive, & model_switch=3 cap');
  }

  // S31: v3.0 task-level counters (REPLAN never resets rework_count, replan=3, swarm_runs<=7, PASS allows MINOR)
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S31-V3-LIMITS');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    assert.equal(runRunner(['run', '--cwd', t.repoDir, '--task', 'S31-V3-LIMITS', '--retry-delay-ms', '10'], t.env).exitCode, 0);

    // Verify PASS blocks MAJOR (F-01) and allows MINOR (F-02) on integrated iter-01 FIRST
    const f1 = path.join(t.taskDir, 'iter-01', 'findings.md');
    fs.mkdirSync(path.dirname(f1), { recursive: true });
    fs.writeFileSync(f1, [
      '# Audit Findings',
      '| ID | Severity | Status | Lane | Lokasi (`file:baris`) | Deskripsi | Bukti / Reproduksi |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-01 | MAJOR | OPEN | agent-01 | `src/a1.js:1` | Bug 1 | `node test` expected 9 got 1 |',
      '| F-02 | MINOR | OPEN | agent-02 | `src/a2.js:1` | Nit | `node lint` style warning on line 1 |',
    ].join('\n'), 'utf8');
    assert.equal(runRunner(['verify', '--cwd', t.repoDir, '--task', 'S31-V3-LIMITS', '--cmd', 'node -e "process.exit(0)"'], t.env).exitCode, 0);
    fs.writeFileSync(path.join(t.taskDir, 'iter-01', 'audit-report.md'), '# Audit iter-01\n', 'utf8');
    const rPassMajor = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S31-V3-LIMITS', '--decision', 'PASS', '--open-findings', 'F-01'], t.env);
    assert.equal(rPassMajor.exitCode, 1);
    assert.equal(rPassMajor.json.status, 'OPEN_FINDINGS');
    fs.writeFileSync(f1, [
      '# Audit Findings',
      '| ID | Severity | Status | Lane | Lokasi (`file:baris`) | Deskripsi | Bukti / Reproduksi |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-02 | MINOR | OPEN | agent-02 | `src/a2.js:1` | Nit | `node lint` style warning on line 1 |',
    ].join('\n'), 'utf8');
    assert.equal(runRunner(['audit-check', '--cwd', t.repoDir, '--task', 'S31-V3-LIMITS'], t.env).exitCode, 0);
    const rPassMinor = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S31-V3-LIMITS', '--decision', 'PASS', '--open-findings', 'F-02'], t.env);
    assert.equal(rPassMinor.exitCode, 0, JSON.stringify(rPassMinor.json));

    // Trigger 1 REWORK (rework_count = 1); F-23 recommended_next_cmd must NOT contain --keep-active-model
    fs.writeFileSync(f1, [
      '# Audit Findings',
      '| ID | Severity | Status | Lane | Lokasi (`file:baris`) | Deskripsi | Bukti / Reproduksi |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-01 | MAJOR | OPEN | agent-01 | `src/a1.js:1` | Bug 1 | `node test` expected 9 got 1 |',
    ].join('\n'), 'utf8');
    const rRw = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S31-V3-LIMITS', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01', '--keep-active-model'], t.env);
    assert.equal(rRw.exitCode, 0, JSON.stringify(rRw.json));
    assert.equal(rRw.json.rework_count, 1);
    assert.ok(!String(rRw.json.recommended_next_cmd || '').includes('--keep-active-model'), `Unexpected bogus --keep-active-model in: ${rRw.json.recommended_next_cmd}`);

    // F-05: PASS right after REWORK must fail because state.integration was reset to null
    const rPassNoInt = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S31-V3-LIMITS', '--decision', 'PASS'], t.env);
    assert.equal(rPassNoInt.exitCode, 1);
    assert.equal(rPassNoInt.json.status, 'INTEGRATION_NOT_PASSED');

    // REPLAN #1, #2, #3 MUST keep rework_count = 1 (NEVER reset!), and REPLAN #4 blocks with exit 2
    for (let rp = 1; rp <= 3; rp += 1) {
      const rRp = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S31-V3-LIMITS', '--decision', 'REPLAN'], t.env);
      assert.equal(rRp.exitCode, 0, JSON.stringify(rRp.json));
      assert.equal(rRp.json.replan_count, rp);
      assert.equal(rRp.json.rework_count, 1, 'REPLAN must NEVER reset rework_count in v3.0');
    }
    const rRp4 = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S31-V3-LIMITS', '--decision', 'REPLAN'], t.env);
    assert.equal(rRp4.exitCode, 2, JSON.stringify(rRp4.json));
    assert.equal(rRp4.json.status, 'MAX_REPLAN_REACHED');
    t.cleanup();

    // swarm_runs cap (max 2 blocks 3rd run with exit 2)
    const tCap = setupSwarm(tmpRoot, mockBin, 'S31-SWARM-RUNS');
    const stFile = path.join(tCap.taskDir, 'state.json');
    const st = JSON.parse(fs.readFileSync(stFile, 'utf8'));
    st.max_swarm_runs = 2;
    st.swarm_runs = 2;
    fs.writeFileSync(stFile, JSON.stringify(st, null, 2), 'utf8');
    const rCap = runRunner(['run', '--cwd', tCap.repoDir, '--task', 'S31-SWARM-RUNS', '--retry-delay-ms', '10'], tCap.env);
    assert.equal(rCap.exitCode, 2, JSON.stringify(rCap.json));
    assert.equal(rCap.json.status, 'MAX_SWARM_RUNS_REACHED');
    tCap.cleanup();
    console.log('PASS S31: v3.0 task-level counters (REPLAN keeps rework_count, replan=3, swarm_runs cap, PASS allows MINOR)');
  }

  // S32: v3.0 Ollama qwen3:4b doctor/enrich (exit 127 & 128), stdio MCP server, approve-plan, & audit-check (+1 -> REJECT)
  {
    // S32a: Unreachable Ollama -> doctor exit 127, enrich exit 128 after retry 1x
    const closedUrl = 'http://127.0.0.1:1';
    const docNoOllama = runRunner(['doctor', '--cwd', tmpRoot, '--ollama-host', closedUrl], { OPENCODE_BIN: mockBin });
    assert.equal(docNoOllama.exitCode, 127);
    assert.equal(docNoOllama.json.action, 'ASK_USER_RETRY_OR_CANCEL');

    const tEn = setupSwarm(tmpRoot, mockBin, 'S32-ENRICH');
    const enFail = runRunner([
      'enrich', '--cwd', tEn.repoDir, '--task', 'S32-ENRICH',
      '--entry-files', 'src/a1.js', '--ollama-host', closedUrl,
    ], tEn.env);
    assert.equal(enFail.exitCode, 128, JSON.stringify(enFail.json));
    assert.equal(enFail.json.status, 'ENRICHER_FAILED');
    assert.equal(enFail.json.attempts, 2, 'Enricher must retry once (2 total attempts)');

    // S32b: Local mock Ollama HTTP server -> doctor exit 0, enrich exit 0 (NDJSON stream + JSON schema + MCP progress + unload)
    let chatCalls = 0;
    let lastChatBody = null;
    let unloadCalled = false;
    const mockOllama = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3:4b-instruct' }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/generate') {
        let gBody = '';
        req.on('data', (c) => { gBody += c.toString('utf8'); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(gBody);
            if (parsed.keep_alive === 0) unloadCalled = true;
          } catch {}
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ done: true }));
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/chat') {
        chatCalls += 1;
        let cBody = '';
        req.on('data', (c) => { cBody += c.toString('utf8'); });
        req.on('end', () => {
          try { lastChatBody = JSON.parse(cBody); } catch {}
          const payload = JSON.stringify({
            summary: 'Mock qwen3:4b-instruct briefing grounded in src/a1.js.',
            key_files_and_symbols: ['src/a1.js: a1'],
            interfaces_and_dependencies: ['none'],
            constraints_risks_unknowns: ['none'],
            suggested_split_hints: ['A1: src/a1.js'],
          });
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          res.write(JSON.stringify({ message: { content: payload.slice(0, 40) }, done: false }) + '\n');
          res.end(JSON.stringify({ message: { content: payload.slice(40) }, done: true, done_reason: 'stop' }) + '\n');
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
    const port = mockOllama.address().port;
    const ollamaUrl = `http://127.0.0.1:${port}`;
    const runRunnerAsync = (args, env = {}) => new Promise((resolve) => {
      const child = spawn(process.execPath, [RUNNER, ...args], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('close', (code) => {
        let json = null;
        try { json = JSON.parse(stdout); } catch {}
        resolve({ exitCode: code ?? -1, stdout, stderr, json });
      });
    });
    try {
      const docOk = await runRunnerAsync(['doctor', '--cwd', tEn.repoDir, '--ollama-host', ollamaUrl], { OPENCODE_BIN: mockBin });
      assert.equal(docOk.exitCode, 0, JSON.stringify(docOk.json));
      assert.equal(docOk.json.ollama.ok, true);
      assert.equal(docOk.json.mcp.ok, true);

      const enOk = await runRunnerAsync([
        'enrich', '--cwd', tEn.repoDir, '--task', 'S32-ENRICH',
        '--entry-files', 'src/a1.js', '--ollama-host', ollamaUrl,
      ], { ...tEn.env, OLLAMA_NUM_GPU: '' });
      assert.equal(enOk.exitCode, 0, JSON.stringify(enOk.json));
      assert.ok(fs.existsSync(path.join(tEn.taskDir, 'context-briefing.md')));
      assert.ok(chatCalls >= 1);
      assert.equal(lastChatBody?.stream, true);
      assert.equal(lastChatBody?.think, false);
      assert.equal(lastChatBody?.keep_alive, '10m');
      assert.equal(lastChatBody?.options?.num_ctx, 6144);
      assert.equal(lastChatBody?.options?.num_predict, 1024);
      assert.equal(lastChatBody?.options?.temperature, 0.0);
      assert.equal(lastChatBody?.options?.repeat_penalty, 1.1);
      assert.equal(lastChatBody?.options?.num_gpu, 34, 'default num_gpu must be 34 when OLLAMA_NUM_GPU is unset');
      assert.deepEqual(lastChatBody?.format?.required, ['summary', 'interfaces_and_dependencies', 'constraints_risks_unknowns', 'suggested_split_hints']);
      assert.equal(lastChatBody?.format?.type, 'object');

      // Explicit OLLAMA_NUM_GPU=auto must omit options.num_gpu
      lastChatBody = null;
      const enAuto = await runRunnerAsync([
        'enrich', '--cwd', tEn.repoDir, '--task', 'S32-ENRICH',
        '--entry-files', 'src/a1.js', '--ollama-host', ollamaUrl,
      ], { ...tEn.env, OLLAMA_NUM_GPU: 'auto' });
      assert.equal(enAuto.exitCode, 0, JSON.stringify(enAuto.json));
      assert.equal(lastChatBody?.options?.num_gpu, undefined, 'OLLAMA_NUM_GPU=auto must omit options.num_gpu');

      // Direct stdio MCP JSON-RPC check with progressToken notifications
      const enricherPath = path.resolve(__dirname, '..', '..', '..', 'context-enricher', 'server.mjs');
      const mcpChild = spawn(process.execPath, [enricherPath], {
        env: { ...process.env, OLLAMA_HOST: ollamaUrl, OLLAMA_MODEL: 'qwen3:4b-instruct' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const responses = [];
      let buf = '';
      mcpChild.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) responses.push(JSON.parse(line));
        }
      });
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'enrich_task_context', arguments: { cwd: tEn.repoDir, entry_files: ['src/a1.js'] }, _meta: { progressToken: 'p-tok-1' } } }) + '\n');
      await new Promise((resolve) => {
        const check = setInterval(() => {
          if (responses.some((r) => r.id === 3)) {
            clearInterval(check);
            resolve();
          }
        }, 30);
        setTimeout(() => { clearInterval(check); resolve(); }, 5000);
      });
      mcpChild.kill();
      assert.equal(responses.find((r) => r.id === 1)?.result?.serverInfo?.version, '3.6.0');
      assert.equal(responses.find((r) => r.id === 2)?.result?.tools?.[0]?.name, 'enrich_task_context');
      assert.equal(responses.find((r) => r.id === 3)?.result?.isError, false);
      assert.ok(responses.find((r) => r.id === 3)?.result?.structuredContent?.briefing?.includes('Mock qwen3:4b-instruct briefing'));
      assert.ok(responses.some((r) => r.method === 'notifications/progress' && r.params?.progressToken === 'p-tok-1'), 'Expected MCP progress notifications');

      // Verify token-budget constants & pre-Phase-2 unload helper sends keep_alive: 0
      const enricherMod = await import(new URL('../../../context-enricher/server.mjs', import.meta.url).href);
      assert.equal(enricherMod.DEFAULT_NUM_CTX, 6144);
      assert.equal(enricherMod.DEFAULT_NUM_PREDICT, 1024);
      assert.equal(enricherMod.PROMPT_OVERHEAD_TOKENS, 512);
      assert.equal(enricherMod.MAX_PROMPT_TOKENS, 4608);
      assert.equal(enricherMod.MAX_CHUNK_CONTENT_TOKENS, 4008);
      assert.equal(enricherMod.DEFAULT_NUM_GPU, 34);
      const uRes = await enricherMod.unloadOllamaModel({ host: ollamaUrl, model: 'qwen3:4b-instruct' });
      assert.equal(uRes.ok, true);
      assert.equal(unloadCalled, true, 'Expected keep_alive:0 unload request');
    } finally {
      mockOllama.close();
    }

    // S32c: approve-plan gate & audit-check (+1 round -> REJECT)
    const rNeedApproval = runRunner(['run', '--cwd', tEn.repoDir, '--task', 'S32-ENRICH', '--require-plan-approval', '--retry-delay-ms', '10'], tEn.env);
    assert.equal(rNeedApproval.exitCode, 1);
    assert.equal(rNeedApproval.json.status, 'PLAN_APPROVAL_REQUIRED');
    const rApprove = runRunner(['approve-plan', '--cwd', tEn.repoDir, '--task', 'S32-ENRICH', '--approved-by', 'USER', '--budget-note', 'ok'], tEn.env);
    assert.equal(rApprove.exitCode, 0, JSON.stringify(rApprove.json));

    const rAud1 = runRunner(['audit-check', '--cwd', tEn.repoDir, '--task', 'S32-ENRICH'], tEn.env);
    assert.equal(rAud1.exitCode, 1);
    assert.equal(rAud1.json.status, 'AUDIT_INVALID_RETRY');
    assert.equal(rAud1.json.audit_rounds, 1);

    const rAud2 = runRunner(['audit-check', '--cwd', tEn.repoDir, '--task', 'S32-ENRICH'], tEn.env);
    assert.equal(rAud2.exitCode, 1);
    assert.equal(rAud2.json.status, 'AUDIT_INVALID_EXHAUSTED');
    assert.equal(rAud2.json.decision, 'REJECT');

    tEn.cleanup();
    console.log('PASS S32: v3.0 Ollama qwen3:4b doctor/enrich (127 & 128), MCP stdio, approve-plan, & audit-check (+1 -> REJECT)');
  }

  // S33: Untracked file archive on checkpoint reset (404) & raw log secret redaction
  {
    const repoDir = path.join(tmpRoot, 'repo-S33-ARCHIVE-REDACT');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    const scenarioFile = path.join(tmpRoot, 'scen-S33.json');
    const eventsFile = path.join(tmpRoot, 'ev-S33.jsonl');
    const env = { OPENCODE_BIN: mockBin, MOCK_SCENARIO_FILE: scenarioFile, MOCK_EVENTS_FILE: eventsFile };
    const ownPath = path.join(tmpRoot, 'own-S33.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/new-a1.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    }, null, 2), 'utf8');
    const ifPath = path.join(tmpRoot, 'if-S33.md');
    fs.writeFileSync(ifPath, '# Shared Interfaces S33\n', 'utf8');
    assert.equal(runRunner(['init', '--cwd', repoDir, '--task', 'S33-ARCHIVE-REDACT', '--ownership', ownPath, '--interfaces', ifPath, '--frozen-files', 'src/contract.js'], env).exitCode, 0);
    const taskDir = path.join(repoDir, '.duo-loop', 'S33-ARCHIVE-REDACT');
    fs.writeFileSync(path.join(taskDir, 'spec.md'), '# Spec S33\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff A1\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-02', 'handoff.md'), '# Handoff A2\n', 'utf8');
    fs.writeFileSync(scenarioFile, JSON.stringify({
      'agent-01': [
        { exitCode: 1, stderr: 'HTTP 404 model not found api_key=leaksecret12345', editFile: 'src/new-a1.js', editContent: 'export const brandNew = 42;\n' },
        { exitCode: 0, editFile: 'src/new-a1.js', editContent: 'export const brandNew = 99;\n' },
      ],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' },
      ],
    }, null, 2), 'utf8');
    const r = runRunner(['run', '--cwd', repoDir, '--task', 'S33-ARCHIVE-REDACT', '--retry-delay-ms', '10'], env);
    assert.equal(r.exitCode, 0, JSON.stringify(r.json));
    const archived = path.join(taskDir, 'agent-01', 'iter-01', 'failed-untracked-1', 'src', 'new-a1.js');
    assert.ok(fs.existsSync(archived), `Expected archived untracked file at ${archived}`);
    assert.ok(fs.readFileSync(archived, 'utf8').includes('42'));
    const stderrLog = fs.readFileSync(path.join(taskDir, 'agent-01', 'iter-01', 'exec-stderr-1.log'), 'utf8');
    assert.ok(!stderrLog.includes('leaksecret12345'), 'Secret must be redacted from saved exec-stderr-1.log');
    assert.ok(stderrLog.includes('<REDACTED>'));
    runRunner(['cleanup-worktrees', '--cwd', repoDir, '--task', 'S33-ARCHIVE-REDACT', '--delete-branches'], env);
    console.log('PASS S33: Untracked files archived on reset & raw stderr logs redacted');
  }

  // S34: audit-check mandatory findings.md, PASS enforces audit_valid, bypassed_guards audit trail
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S34-BYPASS-AUDIT');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    assert.equal(runRunner(['run', '--cwd', t.repoDir, '--task', 'S34-BYPASS-AUDIT', '--retry-delay-ms', '10'], t.env).exitCode, 0);
    const rForce = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S34-BYPASS-AUDIT', '--decision', 'PASS', '--force-pass'], t.env);
    assert.equal(rForce.exitCode, 0, JSON.stringify(rForce.json));
    const st = JSON.parse(fs.readFileSync(path.join(t.taskDir, 'state.json'), 'utf8'));
    assert.ok(Array.isArray(st.bypassed_guards) && st.bypassed_guards.includes('force-pass'));
    const lastHist = st.history[st.history.length - 1];
    assert.ok(Array.isArray(lastHist.bypassed_guards) && lastHist.bypassed_guards.includes('force-pass'));
    t.cleanup();
    console.log('PASS S34: bypassed_guards recorded in state.json and history on --force-pass');
  }

  // S35: Queue separates COOLDOWN_TEMP (429 recovers) vs UNAVAILABLE_HARD (404 stays disabled)
  {
    const qDir = path.join(tmpRoot, 's35-queue-task');
    fs.mkdirSync(qDir, { recursive: true });
    initModelRegistry(qDir, {
      primaries: { 'agent-01': A1_PRIMARY, 'agent-02': A2_PRIMARY },
      availableModelsList: [A1_PRIMARY, A2_PRIMARY, ...QUEUE_MODELS],
    });
    const r1 = await reserveNextFallbackModel(qDir, 'agent-01', { failedModel: QUEUE_MODELS[0], failureCategory: 'RATE_LIMIT', failureReason: '429 temp' });
    assert.equal(r1.ok, true);
    const r2 = await reserveNextFallbackModel(qDir, 'agent-02', { failedModel: QUEUE_MODELS[1], failureCategory: 'MODEL_UNAVAILABLE', failureReason: '404 hard' });
    assert.equal(r2.ok, true);
    const regBefore = readModelRegistry(qDir);
    assert.equal(regBefore.queue[0].status, 'COOLDOWN_TEMP');
    assert.equal(regBefore.queue[1].status, 'UNAVAILABLE_HARD');
    await resetModelsForNewIteration(qDir, ['agent-01', 'agent-02'], null, { keepActiveModel: false, cooldownMs: 0 });
    const regAfter = readModelRegistry(qDir);
    assert.equal(regAfter.queue[0].status, 'AVAILABLE', 'COOLDOWN_TEMP must return to AVAILABLE after cooldown');
    assert.equal(regAfter.queue[1].status, 'UNAVAILABLE_HARD', 'UNAVAILABLE_HARD must remain disabled');
    console.log('PASS S35: Fallback queue separates COOLDOWN_TEMP vs UNAVAILABLE_HARD recovery');
  }

  // S36: Explicit single-lane mode ("mode": "single") runs end-to-end & refuses missing agent-02 in dual mode
  {
    const badDualOwn = { 'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] } };
    const tBad = setupSwarm(tmpRoot, mockBin, 'S36-BAD-DUAL');
    const badOwnPath = path.join(tmpRoot, 's36-bad-dual.json');
    fs.writeFileSync(badOwnPath, JSON.stringify(badDualOwn, null, 2), 'utf8');
    const rBad = runRunner(['init', '--cwd', tBad.repoDir, '--task', 'S36-BAD-DUAL-2', '--ownership', badOwnPath], tBad.env);
    assert.equal(rBad.exitCode, 1);
    assert.equal(rBad.json.status, 'INVALID_OWNERSHIP');
    tBad.cleanup();

    const sRepo = path.join(tmpRoot, 'repo-S36-SINGLE');
    fs.mkdirSync(sRepo, { recursive: true });
    initGitRepo(sRepo);
    const sScenario = path.join(tmpRoot, 'scen-S36.json');
    const sEvents = path.join(tmpRoot, 'ev-S36.jsonl');
    const sEnv = { OPENCODE_BIN: mockBin, MOCK_SCENARIO_FILE: sScenario, MOCK_EVENTS_FILE: sEvents };
    const sOwnPath = path.join(tmpRoot, 'own-S36.json');
    fs.writeFileSync(sOwnPath, JSON.stringify({ mode: 'single', 'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] } }, null, 2), 'utf8');
    const sIfPath = path.join(tmpRoot, 'if-S36.md');
    fs.writeFileSync(sIfPath, '# Shared Interfaces S36\n', 'utf8');
    assert.equal(runRunner(['init', '--cwd', sRepo, '--task', 'S36-SINGLE', '--ownership', sOwnPath, '--interfaces', sIfPath, '--frozen-files', 'src/contract.js'], sEnv).exitCode, 0);
    const sTaskDir = path.join(sRepo, '.duo-loop', 'S36-SINGLE');
    fs.writeFileSync(path.join(sTaskDir, 'spec.md'), '# Spec S36\n', 'utf8');
    fs.writeFileSync(path.join(sTaskDir, 'agent-01', 'handoff.md'), '# Handoff A1\n', 'utf8');
    const rBadAgent = runRunner(['run', '--cwd', sRepo, '--task', 'S36-SINGLE', '--agents', 'agent-02', '--retry-delay-ms', '10'], sEnv);
    assert.equal(rBadAgent.exitCode, 1);
    fs.writeFileSync(sScenario, JSON.stringify({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 77;\n' }],
    }, null, 2), 'utf8');
    const rRun = runRunner(['run', '--cwd', sRepo, '--task', 'S36-SINGLE', '--retry-delay-ms', '10'], sEnv);
    assert.equal(rRun.exitCode, 0, JSON.stringify(rRun.json));
    assert.equal(rRun.json.integration.status, 'INTEGRATED');
    assert.ok(fs.readFileSync(path.join(sRepo, 'src/a1.js'), 'utf8').includes('77'));
    assert.equal(runRunner(['verify', '--cwd', sRepo, '--task', 'S36-SINGLE', '--cmd', 'node -e "process.exit(0)"'], sEnv).exitCode, 0);
    fs.writeFileSync(path.join(sTaskDir, 'iter-01', 'audit-report.md'), '# Audit iter-01\nSingle-lane passed.\n', 'utf8');
    fs.writeFileSync(path.join(sTaskDir, 'iter-01', 'findings.md'), '# Findings\n| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |\n| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n', 'utf8');
    assert.equal(runRunner(['audit-check', '--cwd', sRepo, '--task', 'S36-SINGLE'], sEnv).exitCode, 0);
    const rPass = runRunner(['eval-update', '--cwd', sRepo, '--task', 'S36-SINGLE', '--decision', 'PASS'], sEnv);
    assert.equal(rPass.exitCode, 0, JSON.stringify(rPass.json));
    runRunner(['cleanup-worktrees', '--cwd', sRepo, '--task', 'S36-SINGLE', '--delete-branches'], sEnv);
    console.log('PASS S36: Explicit single-lane mode works end-to-end while dual remains strict default');
  }

  // S37: F-02 assertSafeChildPath rejects parent-dir junction and dangling file symlink
  {
    const rootDir = path.join(tmpRoot, 's37-root');
    const outsideDir = path.join(tmpRoot, 's37-outside');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside', 'utf8');

    const junctionPath = path.join(rootDir, 'linked');
    let junctionTested = false;
    try {
      fs.symlinkSync(outsideDir, junctionPath, IS_WIN ? 'junction' : 'dir');
      junctionTested = true;
      const resJ = assertSafeChildPath(rootDir, 'linked/secret.txt', { rejectSymlink: true });
      assert.equal(resJ.ok, false, `Expected junction traversal rejected, got: ${JSON.stringify(resJ)}`);
    } catch (err) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(err?.code)) throw err;
    }

    const danglingPath = path.join(rootDir, 'dangling.txt');
    let danglingTested = false;
    try {
      fs.symlinkSync(path.join(outsideDir, 'missing.txt'), danglingPath, 'file');
      danglingTested = true;
      const resD = assertSafeChildPath(rootDir, 'dangling.txt', { rejectSymlink: true });
      assert.equal(resD.ok, false, `Expected dangling symlink rejected, got: ${JSON.stringify(resD)}`);
    } catch (err) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(err?.code)) throw err;
    }
    assert.ok(junctionTested || danglingTested, 'Expected at least junction or symlink test to run');
    console.log(`PASS S37: F-02 assertSafeChildPath blocks junction (${junctionTested}) / dangling symlink (${danglingTested})`);
  }

  // S38: F-04/F-29/F-30/F-31 ownership manifest aliases, self_test_cmd digest, and non-waivable cross-lane import
  {
    const badPaths = [
      '.GIT/hooks/pre-commit',
      '.DUO-LOOP/T1/state.json',
      'src/foo.ts.',
      'C:foo.ts',
    ];
    for (const bp of badPaths) {
      const v = validateOwnershipManifest({
        'agent-01': { primary_model: A1_PRIMARY, editable_files: [bp] },
        'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
      }, []);
      assert.equal(v.ok, false, `Expected invalid ownership path rejected: ${bp}`);
    }
    const vBadBatch = validateOwnershipManifest({
      'agent-01': {
        primary_model: A1_PRIMARY,
        editable_files: ['src/a1.js'],
        batches: [{ id: '..', label: 'Traversal', editable_files: ['src/a1.js'] }],
      },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    }, []);
    assert.equal(vBadBatch.ok, false, 'Expected batch.id=".." rejected');

    const baseOwn = {
      'agent-01': {
        primary_model: A1_PRIMARY,
        editable_files: ['src/a1.js'],
        batches: [{ id: 'b1', label: 'Batch 1', editable_files: ['src/a1.js'], self_test_cmd: 'node -e "process.exit(0)"' }],
        self_test_cmd: 'node -e "process.exit(0)"',
      },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    };
    const laneMutated = structuredClone(baseOwn);
    laneMutated['agent-01'].self_test_cmd = 'node -e "process.exit(1)"';
    const batchMutated = structuredClone(baseOwn);
    batchMutated['agent-01'].batches[0].self_test_cmd = 'node -e "process.exit(2)"';
    const d0 = computeOwnershipDigest(validateOwnershipManifest(baseOwn, []).normalized);
    const d1 = computeOwnershipDigest(validateOwnershipManifest(laneMutated, []).normalized);
    const d2 = computeOwnershipDigest(validateOwnershipManifest(batchMutated, []).normalized);
    assert.notEqual(d0, d1, 'computeOwnershipDigest must change when lane self_test_cmd changes');
    assert.notEqual(d0, d2, 'computeOwnershipDigest must change when batch self_test_cmd changes');

    const wlRepo = path.join(tmpRoot, 's38-wl');
    fs.mkdirSync(path.join(wlRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wlRepo, 'src', 'a1.js'), "import { a2 } from './a2.js';\nexport const a1 = () => a2();\n", 'utf8');
    fs.writeFileSync(path.join(wlRepo, 'src', 'a2.js'), 'export const a2 = () => 2;\n', 'utf8');
    const wlOwn = validateOwnershipManifest({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    }, []).normalized;
    const wlRes = evaluateSwarmWorkload(wlRepo, path.join(tmpRoot, 's38-task'), wlOwn, { allowImbalanced: true });
    assert.equal(wlRes.blocked, true, 'allowImbalanced MUST NOT waive CROSS_LANE_IMPORT');
    assert.equal(wlRes.status, 'CROSS_LANE_IMPORT');
    console.log('PASS S38: F-04/F-29/F-30/F-31 manifest aliases, batch "..", self_test_cmd digest, and non-waivable cross-lane import');
  }

  // S39: F-01 auditWorktreeChanges surfaces git errors & F-07 checkFrozenViolations catches git mv rename + non-ASCII + git error
  {
    const rDir = path.join(tmpRoot, 's39-repo');
    fs.mkdirSync(rDir, { recursive: true });
    const baseSha = initGitRepo(rDir);

    const badAudit1 = auditWorktreeChanges(rDir, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', ['src/a1.js'], ['src/contract.js']);
    assert.equal(badAudit1.ok, false, 'Invalid baseCommit must fail auditWorktreeChanges');
    assert.ok(badAudit1.audit_error || badAudit1.error, 'auditWorktreeChanges must surface error text');

    const badAudit2 = auditWorktreeChanges(rDir, '--output=evil', ['src/a1.js'], ['src/contract.js']);
    assert.equal(badAudit2.ok, false, 'Flag-like baseCommit must fail auditWorktreeChanges');

    // Add non-ASCII frozen file to baseline
    const nonAsciiRel = 'src/café.js';
    fs.writeFileSync(path.join(rDir, nonAsciiRel), 'export const cafe = 1;\n', 'utf8');
    spawnSync('git', ['add', '--', nonAsciiRel], { cwd: rDir, shell: false });
    spawnSync('git', ['commit', '-m', 'chore: add non-ascii frozen file'], { cwd: rDir, shell: false });
    const sha2 = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: rDir, encoding: 'utf8', shell: false }).stdout.trim();

    // git mv frozen contract file -> must still be caught!
    const mvRes = spawnSync('git', ['mv', 'src/contract.js', 'src/contract_moved.js'], { cwd: rDir, shell: false });
    assert.equal(mvRes.status, 0);
    // Modify non-ASCII frozen file
    fs.writeFileSync(path.join(rDir, nonAsciiRel), 'export const cafe = 2;\n', 'utf8');

    const violations = checkFrozenViolations(rDir, sha2, ['src/contract.js', nonAsciiRel]);
    assert.ok(violations.includes('src/contract.js'), `Expected renamed frozen file caught, got: ${JSON.stringify(violations)}`);
    assert.ok(violations.includes(nonAsciiRel), `Expected non-ASCII frozen file caught, got: ${JSON.stringify(violations)}`);

    assert.throws(
      () => checkFrozenViolations(rDir, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', ['src/contract.js']),
      (err) => err?.code === 'AUDIT_ERROR',
      'checkFrozenViolations must throw AUDIT_ERROR on git failure'
    );
    assert.ok(baseSha);
    console.log('PASS S39: F-01 auditWorktreeChanges error surfacing & F-07 checkFrozenViolations rename/non-ASCII/error throw');
  }

  // S40: F-03 stale patch non-replay, F-28 deletion-only auto-clean & conflict preserve, F-26 rollback on failure, F-27 mode 120000
  {
    // S40a: F-03 stale patch left in integration/agent-01.patch MUST NOT be replayed when Run 2 makes 0 tracked edits
    const t = setupSwarm(tmpRoot, mockBin, 'S40A-STALE-PATCH');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 111;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 222;\n' }],
    });
    assert.equal(runRunner(['run', '--cwd', t.repoDir, '--task', 'S40A-STALE-PATCH', '--retry-delay-ms', '10'], t.env).exitCode, 0);
    const stalePatchPath = path.join(t.taskDir, 'integration', 'agent-01.patch');
    assert.ok(fs.existsSync(stalePatchPath), 'Expected Run 1 to leave agent-01.patch');
    // Reset main workspace to baseline and reset agent-01 worktree to baseline (0 tracked edits)
    spawnSync('git', ['checkout', '--', 'src/a1.js', 'src/a2.js'], { cwd: t.repoDir, shell: false });
    const a1State = JSON.parse(fs.readFileSync(path.join(t.taskDir, 'agent-01', 'state.json'), 'utf8'));
    const a2State = JSON.parse(fs.readFileSync(path.join(t.taskDir, 'agent-02', 'state.json'), 'utf8'));
    spawnSync('git', ['reset', '--hard', t.baseCommit], { cwd: a1State.worktree_dir, shell: false });
    // Run gate directly while stale agent-01.patch still exists on disk and agent-01 has 0 tracked changes!
    const gateRes = await runIntegrationGate({
      repoCwd: t.repoDir,
      taskDir: t.taskDir,
      taskId: 'S40A-STALE-PATCH',
      baseCommit: t.baseCommit,
      ownership: {
        'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
        'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
      },
      frozenFiles: ['src/contract.js'],
      agentStates: { 'agent-01': a1State, 'agent-02': a2State },
      applyToWorkspace: true,
      linkDeps: false,
    });
    assert.equal(gateRes.ok, true, JSON.stringify(gateRes.result));
    assert.equal(fs.readFileSync(path.join(t.repoDir, 'src', 'a1.js'), 'utf8').replace(/\r\n/g, '\n'), 'export const a1 = () => 0;\n', 'Stale agent-01.patch MUST NOT be replayed');
    assert.ok(fs.readFileSync(path.join(t.repoDir, 'src', 'a2.js'), 'utf8').includes('222'));
    t.cleanup();

    // S40b: F-28 deletion-only prior integration auto-clean & conflict preserving prior integration
    const tDel = setupSwarm(tmpRoot, mockBin, 'S40B-DEL-CLEAN');
    tDel.setScenario({
      'agent-01': [{ exitCode: 0, deleteFile: 'src/a1.js' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const rDel1 = runRunner(['run', '--cwd', tDel.repoDir, '--task', 'S40B-DEL-CLEAN', '--retry-delay-ms', '10'], tDel.env);
    assert.equal(rDel1.exitCode, 0, JSON.stringify(rDel1.json));
    assert.equal(fs.existsSync(path.join(tDel.repoDir, 'src', 'a1.js')), false, 'Run 1 should delete src/a1.js');
    assert.deepEqual(rDel1.json.integration.applied_deletions, ['src/a1.js']);
    // Delete-only prior cleanup: mark agent-01 deletion-only result.json and verify cleanup restores src/a1.js then applies new edit
    const delResultFile = path.join(tDel.taskDir, 'integration', 'result.json');
    const delResult = JSON.parse(fs.readFileSync(delResultFile, 'utf8'));
    delResult.applied_checksums = {};
    fs.writeFileSync(delResultFile, JSON.stringify(delResult, null, 2), 'utf8');
    spawnSync('git', ['checkout', '--', 'src/a2.js'], { cwd: tDel.repoDir, shell: false });
    const fDel = path.join(tDel.taskDir, 'iter-01', 'findings.md');
    fs.mkdirSync(path.dirname(fDel), { recursive: true });
    fs.writeFileSync(fDel, '# Findings\n| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |\n| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n| F-01 | MAJOR | OPEN | agent-01 | `src/a2.js:1` | Restore a1 | `node test` expected a1 restored |\n', 'utf8');
    assert.equal(runRunner(['eval-update', '--cwd', tDel.repoDir, '--task', 'S40B-DEL-CLEAN', '--decision', 'REWORK', '--agents', 'agent-01', '--open-findings', 'F-01'], tDel.env).exitCode, 0);
    tDel.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 40;\n' }],
    });
    const rDel2 = runRunner(['run', '--cwd', tDel.repoDir, '--task', 'S40B-DEL-CLEAN', '--agents', 'agent-01', '--retry-delay-ms', '10'], tDel.env);
    assert.equal(rDel2.exitCode, 0, JSON.stringify(rDel2.json));
    assert.equal(rDel2.json.integration.auto_cleaned_prior_integration, true);
    assert.ok(fs.readFileSync(path.join(tDel.repoDir, 'src', 'a1.js'), 'utf8').includes('40'));
    // Conflict on Run 3 must preserve prior integration state (src/a1.js === 40)
    fs.writeFileSync(path.join(tDel.repoDir, 'src', 'a2.js'), 'export const a2 = () => 999; // manual user edit\n', 'utf8');
    const a1Del = JSON.parse(fs.readFileSync(path.join(tDel.taskDir, 'agent-01', 'state.json'), 'utf8'));
    const a2Del = JSON.parse(fs.readFileSync(path.join(tDel.taskDir, 'agent-02', 'state.json'), 'utf8'));
    const rConflict = await runIntegrationGate({
      repoCwd: tDel.repoDir,
      taskDir: tDel.taskDir,
      taskId: 'S40B-DEL-CLEAN',
      baseCommit: tDel.baseCommit,
      ownership: {
        'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
        'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
      },
      frozenFiles: ['src/contract.js'],
      agentStates: { 'agent-01': a1Del, 'agent-02': a2Del },
      applyToWorkspace: true,
      linkDeps: false,
    });
    assert.equal(rConflict.exitCode, 6);
    assert.equal(rConflict.result.status, 'INTEGRATION_CONFLICT');
    assert.ok(fs.readFileSync(path.join(tDel.repoDir, 'src', 'a1.js'), 'utf8').includes('40'), 'Conflict must preserve prior integration file');
    assert.ok(fs.readFileSync(path.join(tDel.repoDir, 'src', 'a2.js'), 'utf8').includes('manual user edit'));
    tDel.cleanup();

    // S40c: F-26 apply failure (dir collision on untracked file) leaves repoCwd untouched & F-27 rejects mode 120000 patch
    const tRb = setupSwarm(tmpRoot, mockBin, 'S40C-ROLLBACK-120000');
    const ownRbPath = path.join(tmpRoot, 'own-s40c.json');
    fs.writeFileSync(ownRbPath, JSON.stringify({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/new-a2.js'] },
    }, null, 2), 'utf8');
    const taskRbId = 'S40C-RB2';
    const repoRb = path.join(tmpRoot, 'repo-S40C-RB2');
    fs.mkdirSync(repoRb, { recursive: true });
    const baseRb = initGitRepo(repoRb);
    const ifRb = path.join(tmpRoot, 'if-s40c.md');
    fs.writeFileSync(ifRb, '# Interfaces\n', 'utf8');
    const scenRb = path.join(tmpRoot, 'scen-s40c.json');
    const evRb = path.join(tmpRoot, 'ev-s40c.jsonl');
    const envRb = { OPENCODE_BIN: mockBin, MOCK_SCENARIO_FILE: scenRb, MOCK_EVENTS_FILE: evRb };
    assert.equal(runRunner(['init', '--cwd', repoRb, '--task', taskRbId, '--ownership', ownRbPath, '--interfaces', ifRb, '--frozen-files', 'src/contract.js'], envRb).exitCode, 0);
    const taskRbDir = path.join(repoRb, '.duo-loop', taskRbId);
    fs.writeFileSync(path.join(taskRbDir, 'spec.md'), '# Spec\n', 'utf8');
    fs.writeFileSync(path.join(taskRbDir, 'agent-01', 'handoff.md'), '# H1\n', 'utf8');
    fs.writeFileSync(path.join(taskRbDir, 'agent-02', 'handoff.md'), '# H2\n', 'utf8');
    // Plant directory collision at repoRb/src/new-a2.js so copy fails/conflicts while agent-01 modifies src/a1.js
    fs.mkdirSync(path.join(repoRb, 'src', 'new-a2.js'), { recursive: true });
    fs.writeFileSync(scenRb, JSON.stringify({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 888;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/new-a2.js', editContent: 'export const n2 = 1;\n' }],
    }), 'utf8');
    const rRb = runRunner(['run', '--cwd', repoRb, '--task', taskRbId, '--retry-delay-ms', '10'], envRb);
    assert.notEqual(rRb.exitCode, 0, 'Dir collision must fail integration');
    assert.equal(fs.readFileSync(path.join(repoRb, 'src', 'a1.js'), 'utf8').replace(/\r\n/g, '\n'), 'export const a1 = () => 0;\n', 'Partial apply must NOT leak src/a1.js on failure/rollback');
    // F-27: inject git index symlink entry (mode 120000) in agent-01 worktree (works on Windows without symlink privilege!)
    const a1RbState = JSON.parse(fs.readFileSync(path.join(taskRbDir, 'agent-01', 'state.json'), 'utf8'));
    const a2RbState = JSON.parse(fs.readFileSync(path.join(taskRbDir, 'agent-02', 'state.json'), 'utf8'));
    fs.rmdirSync(path.join(repoRb, 'src', 'new-a2.js'));
    const blobSha = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: a1RbState.worktree_dir, input: '../outside.txt', encoding: 'utf8', shell: false }).stdout.trim();
    const uiRes = spawnSync('git', ['update-index', '--add', '--cacheinfo', '120000', blobSha, 'src/a1.js'], { cwd: a1RbState.worktree_dir, shell: false });
    assert.equal(uiRes.status, 0);
    const rSym = await runIntegrationGate({
      repoCwd: repoRb,
      taskDir: taskRbDir,
      taskId: taskRbId,
      baseCommit: baseRb,
      ownership: {
        'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
        'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/new-a2.js'] },
      },
      frozenFiles: ['src/contract.js'],
      agentStates: { 'agent-01': a1RbState, 'agent-02': a2RbState },
      applyToWorkspace: true,
      linkDeps: false,
    });
    assert.equal(rSym.exitCode, 3, JSON.stringify(rSym.result));
    assert.equal(rSym.result.status, 'OWNERSHIP_VIOLATION');
    runRunner(['cleanup-worktrees', '--cwd', repoRb, '--task', taskRbId, '--delete-branches'], envRb);
    tRb.cleanup();
    console.log('PASS S40: F-03 stale patch, F-28 deletion-only auto-clean & conflict preserve, F-26 rollback safety, F-27 mode 120000 reject');
  }

  // S41: F-05 multi-iteration PASS blocked when state.integration.iteration is stale from Iter 1
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S41-STALE-INT-ITER');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    assert.equal(runRunner(['run', '--cwd', t.repoDir, '--task', 'S41-STALE-INT-ITER', '--retry-delay-ms', '10'], t.env).exitCode, 0);
    // Simulate iteration 2 where stale state.integration from iter 1 was left behind
    const stFile = path.join(t.taskDir, 'state.json');
    const st = JSON.parse(fs.readFileSync(stFile, 'utf8'));
    st.iteration = 2;
    st.integration = { ...st.integration, passed: true, iteration: 1 };
    fs.writeFileSync(stFile, JSON.stringify(st, null, 2), 'utf8');
    assert.equal(runRunner(['verify', '--cwd', t.repoDir, '--task', 'S41-STALE-INT-ITER', '--cmd', 'node -e "process.exit(0)"'], t.env).exitCode, 0);
    const iter2Dir = path.join(t.taskDir, 'iter-02');
    fs.mkdirSync(iter2Dir, { recursive: true });
    fs.writeFileSync(path.join(iter2Dir, 'audit-report.md'), '# Audit iter-02\n', 'utf8');
    fs.writeFileSync(path.join(iter2Dir, 'findings.md'), '# Findings\n| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |\n| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n', 'utf8');
    assert.equal(runRunner(['audit-check', '--cwd', t.repoDir, '--task', 'S41-STALE-INT-ITER'], t.env).exitCode, 0);
    const rStale = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S41-STALE-INT-ITER', '--decision', 'PASS'], t.env);
    assert.equal(rStale.exitCode, 1, JSON.stringify(rStale.json));
    assert.equal(rStale.json.status, 'INTEGRATION_NOT_PASSED');
    t.cleanup();
    console.log('PASS S41: F-05 multi-iteration PASS rejects stale state.integration.iteration from Iter 1');
  }

  // S42: F-06 findings.md heading/bullet block, fenced code block ignored, escaped \|, non-F- heading close, malformed header
  {
    // Direct parser unit assertions: escaped \| & non-F- heading closes block
    const parsedMeta = parseFindingsMarkdownWithMeta([
      '# Findings',
      '| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-01 | MAJOR | OPEN | agent-01 | `src/a1.js:1` | Pipe A \\| B | Output `a \\| b` returned 1 |',
      '',
      '### F-02',
      '- Severity: CRITICAL',
      '- Status: OPEN',
      '- Location: `src/a1.js:1`',
      '- Evidence: `node test` failed with exit 1',
      '',
      '## Notes',
      '- Location: `src/fake.js:99`',
    ].join('\n'));
    assert.equal(parsedMeta.ok, true);
    assert.ok(parsedMeta.findings.get('F-01')?.description.includes('A | B'), 'Escaped \\| must parse cleanly');
    assert.equal(parsedMeta.findings.get('F-02')?.severity, 'CRITICAL');
    assert.equal(parsedMeta.findings.get('F-02')?.status, 'OPEN');
    assert.ok(parsedMeta.findings.get('F-02')?.location.includes('src/a1.js:1'), 'Non-F- heading must close F-02 block');

    const t = setupSwarm(tmpRoot, mockBin, 'S42-FINDINGS-PARSE');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    assert.equal(runRunner(['run', '--cwd', t.repoDir, '--task', 'S42-FINDINGS-PARSE', '--retry-delay-ms', '10'], t.env).exitCode, 0);
    assert.equal(runRunner(['verify', '--cwd', t.repoDir, '--task', 'S42-FINDINGS-PARSE', '--cmd', 'node -e "process.exit(0)"'], t.env).exitCode, 0);
    const iter1Dir = path.join(t.taskDir, 'iter-01');
    fs.writeFileSync(path.join(iter1Dir, 'audit-report.md'), '# Audit iter-01\n', 'utf8');
    const fPath = path.join(iter1Dir, 'findings.md');

    // Malformed header rejected by audit-check
    fs.writeFileSync(fPath, '# Findings\n| ID | Severity | Status | Locaton | Bukti |\n| :--- | :--- | :--- | :--- | :--- |\n| F-01 | MAJOR | OPEN | src/a1.js:1 | test failed |\n', 'utf8');
    const rBadHdr = runRunner(['audit-check', '--cwd', t.repoDir, '--task', 'S42-FINDINGS-PARSE'], t.env);
    assert.equal(rBadHdr.exitCode, 1, JSON.stringify(rBadHdr.json));
    assert.equal(rBadHdr.json.status, 'AUDIT_INVALID_RETRY');

    // Heading/bullet OPEN CRITICAL blocks PASS
    fs.writeFileSync(fPath, [
      '# Findings',
      '### F-01',
      '- Severity: CRITICAL',
      '- Status: OPEN',
      '- Location: `src/a1.js:1`',
      '- Evidence: `node test` failed with exit 1',
    ].join('\n'), 'utf8');
    assert.equal(runRunner(['audit-check', '--cwd', t.repoDir, '--task', 'S42-FINDINGS-PARSE'], t.env).exitCode, 0);
    const rBlockCrit = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S42-FINDINGS-PARSE', '--decision', 'PASS'], t.env);
    assert.equal(rBlockCrit.exitCode, 1, JSON.stringify(rBlockCrit.json));
    assert.equal(rBlockCrit.json.status, 'OPEN_FINDINGS');

    // Fenced-code-block fake table ignored -> PASS succeeds
    fs.writeFileSync(fPath, [
      '# Findings',
      '| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '',
      'Example template:',
      '```markdown',
      '| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-99 | CRITICAL | OPEN | agent-01 | `src/a1.js:1` | Fake example | `node test` fake |',
      '```',
    ].join('\n'), 'utf8');
    assert.equal(runRunner(['audit-check', '--cwd', t.repoDir, '--task', 'S42-FINDINGS-PARSE'], t.env).exitCode, 0);
    const rFenceOk = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S42-FINDINGS-PARSE', '--decision', 'PASS'], t.env);
    assert.equal(rFenceOk.exitCode, 0, JSON.stringify(rFenceOk.json));
    t.cleanup();
    console.log('PASS S42: F-06 findings.md block CRITICAL, fenced table ignore, escaped \\|, non-F- heading close, malformed header');
  }

  // S43: F-10 .lock cleanup on all commands & F-21 ownership_sha256 tamper rejected by verify and eval-update PASS
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S43-LOCK-TAMPER');
    const lockFile = path.join(t.taskDir, '.lock');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    assert.equal(runRunner(['run', '--cwd', t.repoDir, '--task', 'S43-LOCK-TAMPER', '--retry-delay-ms', '10'], t.env).exitCode, 0);
    assert.equal(fs.existsSync(lockFile), false, '.lock leaked after run');

    assert.equal(runRunner(['approve-plan', '--cwd', t.repoDir, '--task', 'S43-LOCK-TAMPER', '--approved-by', 'USER'], t.env).exitCode, 0);
    assert.equal(fs.existsSync(lockFile), false, '.lock leaked after approve-plan');

    assert.equal(runRunner(['verify', '--cwd', t.repoDir, '--task', 'S43-LOCK-TAMPER', '--cmd', 'node -e "process.exit(0)"'], t.env).exitCode, 0);
    assert.equal(fs.existsSync(lockFile), false, '.lock leaked after verify');

    // Failure exit of audit-check (missing audit-report/findings) must also release .lock
    assert.equal(runRunner(['audit-check', '--cwd', t.repoDir, '--task', 'S43-LOCK-TAMPER'], t.env).exitCode, 1);
    assert.equal(fs.existsSync(lockFile), false, '.lock leaked after failing audit-check');

    fs.mkdirSync(path.join(t.taskDir, 'iter-01'), { recursive: true });
    fs.writeFileSync(path.join(t.taskDir, 'iter-01', 'audit-report.md'), '# Audit\n', 'utf8');
    fs.writeFileSync(path.join(t.taskDir, 'iter-01', 'findings.md'), '# Findings\n| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |\n| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n', 'utf8');
    assert.equal(runRunner(['audit-check', '--cwd', t.repoDir, '--task', 'S43-LOCK-TAMPER'], t.env).exitCode, 0);
    assert.equal(fs.existsSync(lockFile), false, '.lock leaked after passing audit-check');

    // Tamper ownership.json after init/run -> verify & eval-update PASS must reject exit 3 OWNERSHIP_MUTATED
    const ownFile = path.join(t.taskDir, 'ownership.json');
    const ownOrig = fs.readFileSync(ownFile, 'utf8');
    const tampered = JSON.parse(ownOrig);
    tampered['agent-01'].self_test_cmd = 'node -e "console.log(1)"';
    fs.writeFileSync(ownFile, JSON.stringify(tampered, null, 2), 'utf8');

    const rVerifyTamper = runRunner(['verify', '--cwd', t.repoDir, '--task', 'S43-LOCK-TAMPER', '--cmd', 'node -e "process.exit(0)"'], t.env);
    assert.equal(rVerifyTamper.exitCode, 3, JSON.stringify(rVerifyTamper.json));
    assert.equal(rVerifyTamper.json.status, 'OWNERSHIP_MUTATED');
    assert.equal(fs.existsSync(lockFile), false, '.lock leaked after verify OWNERSHIP_MUTATED');

    const rPassTamper = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S43-LOCK-TAMPER', '--decision', 'PASS'], t.env);
    assert.equal(rPassTamper.exitCode, 3, JSON.stringify(rPassTamper.json));
    assert.equal(rPassTamper.json.status, 'OWNERSHIP_MUTATED');
    assert.equal(fs.existsSync(lockFile), false, '.lock leaked after eval-update OWNERSHIP_MUTATED');

    fs.writeFileSync(ownFile, ownOrig, 'utf8');
    t.cleanup();
    console.log('PASS S43: F-10 .lock released cleanly & F-21 ownership_sha256 tamper rejected (exit 3)');
  }

  // S44: F-14 --resume preserves lane_repair_attempts and refuses after repair_exhausted: true
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S44-RESUME-REPAIR');
    t.setScenario({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 2;\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 3;\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 4;\n' },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const r1 = runRunner([
      'run', '--cwd', t.repoDir, '--task', 'S44-RESUME-REPAIR',
      '--lane-cmd-a1', 'node -e "process.exit(1)"',
      '--retry-delay-ms', '10',
    ], t.env);
    assert.equal(r1.exitCode, 1);
    assert.equal(r1.json.agents['agent-01'].repair_exhausted, true);

    if (fs.existsSync(t.eventsFile)) fs.unlinkSync(t.eventsFile);
    const rRefused = runRunner([
      'run', '--cwd', t.repoDir, '--task', 'S44-RESUME-REPAIR',
      '--lane-cmd-a1', 'node -e "process.exit(1)"',
      '--resume', '--retry-delay-ms', '10',
    ], t.env);
    assert.equal(rRefused.exitCode, 1, JSON.stringify(rRefused.json));
    assert.equal(rRefused.json.repair_exhausted, true);
    assert.equal(readEvents(t.eventsFile).length, 0, 'Refused --resume must NOT spawn OpenCode');

    // Simulate crash at lane_repair_attempts=2 (not exhausted yet) -> --resume allows ONLY 1 remaining repair (total 3)
    const a1StateFile = path.join(t.taskDir, 'agent-01', 'state.json');
    const a1St = JSON.parse(fs.readFileSync(a1StateFile, 'utf8'));
    a1St.repair_exhausted = false;
    a1St.status = 'EXEC_ERROR';
    a1St.lane_repair_attempts = 2;
    fs.writeFileSync(a1StateFile, JSON.stringify(a1St, null, 2), 'utf8');
    t.setScenario({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 5;\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 6;\n' },
      ],
    });
    const rPartial = runRunner([
      'run', '--cwd', t.repoDir, '--task', 'S44-RESUME-REPAIR',
      '--lane-cmd-a1', 'node -e "process.exit(1)"',
      '--resume', '--retry-delay-ms', '10',
    ], t.env);
    assert.equal(rPartial.exitCode, 1);
    assert.equal(rPartial.json.agents['agent-01'].repair_exhausted, true);
    const spawns = readEvents(t.eventsFile).filter((e) => e.phase === 'start' && e.lane === 'agent-01');
    assert.equal(spawns.length, 1, `Expected ONLY 1 remaining repair spawn when lane_repair_attempts=2 (batch already DONE), got ${spawns.length}`);
    t.cleanup();
    console.log('PASS S44: F-14 --resume refuses repair_exhausted and preserves lane_repair_attempts across resume');
  }

  // S45: F-15 self_test_cmd repair loop (model_switch=3 cap, failed repGuard blocks READY even if selfTestCmd exits 0) & F-16 prose-only guard on Batch 2+
  {
    // S45a: model_switch=3 cap inside self_test_cmd repair loop
    const tSw = setupSwarm(tmpRoot, mockBin, 'S45A-ST-SWCAP');
    tSw.setScenario({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' },
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s45a_1', '404') },
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s45a_2', '404') },
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s45a_3', '404') },
        { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jErr('s45a_4', '404') },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const rSw = runRunner([
      'run', '--cwd', tSw.repoDir, '--task', 'S45A-ST-SWCAP',
      '--lane-cmd-a1', 'node -e "process.exit(1)"',
      '--retry-delay-ms', '10',
    ], tSw.env);
    assert.equal(rSw.exitCode, 43, JSON.stringify(rSw.json));
    assert.equal(rSw.json.agents['agent-01'].status, 'MODEL_SWITCH_LIMIT_REACHED');
    assert.equal(rSw.json.agents['agent-01'].failover_count, 3);
    tSw.cleanup();

    // S45b: failed repGuard (SYNTAX_ERROR) blocks READY even when selfTestCmd exits 0 on the broken file
    const tRg = setupSwarm(tmpRoot, mockBin, 'S45B-REPGUARD');
    tRg.setScenario({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const broken = (; // 1\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const broken = (; // 2\n' },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const broken = (; // 3\n' },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    const rRg = runRunner([
      'run', '--cwd', tRg.repoDir, '--task', 'S45B-REPGUARD',
      '--lane-cmd-a1', 'node -e "const s=require(\'node:fs\').readFileSync(\'src/a1.js\',\'utf8\'); process.exit(s.includes(\'broken\')?0:1);"',
      '--retry-delay-ms', '10',
    ], tRg.env);
    assert.equal(rRg.exitCode, 1, JSON.stringify(rRg.json));
    assert.equal(rRg.json.agents['agent-01'].status, 'SYNTAX_ERROR', 'Failed repGuard MUST block READY even if selfTestCmd exits 0');
    tRg.cleanup();

    // S45c: F-16 prose-only guard on Batch 2+ (Batch 1 edits src/a1.js, Batch 2 exits 0 with zero edits)
    const repoB2 = path.join(tmpRoot, 'repo-S45C-B2PROSE');
    fs.mkdirSync(repoB2, { recursive: true });
    initGitRepo(repoB2);
    fs.writeFileSync(path.join(repoB2, 'src', 'a1_b.js'), 'export const a1b = () => 0;\n', 'utf8');
    spawnSync('git', ['add', '.'], { cwd: repoB2, shell: false });
    spawnSync('git', ['commit', '-m', 'chore: add second file'], { cwd: repoB2, shell: false });
    const ownB2 = path.join(tmpRoot, 'own-s45c.json');
    fs.writeFileSync(ownB2, JSON.stringify({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js', 'src/a1_b.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    }, null, 2), 'utf8');
    const scenB2 = path.join(tmpRoot, 'scen-s45c.json');
    const evB2 = path.join(tmpRoot, 'ev-s45c.jsonl');
    const envB2 = { OPENCODE_BIN: mockBin, MOCK_SCENARIO_FILE: scenB2, MOCK_EVENTS_FILE: evB2 };
    assert.equal(runRunner(['init', '--cwd', repoB2, '--task', 'S45C-B2PROSE', '--ownership', ownB2, '--frozen-files', 'src/contract.js'], envB2).exitCode, 0);
    const taskB2 = path.join(repoB2, '.duo-loop', 'S45C-B2PROSE');
    fs.writeFileSync(path.join(taskB2, 'spec.md'), '# Spec\n', 'utf8');
    fs.writeFileSync(path.join(taskB2, 'agent-01', 'handoff.md'), '# H1\n', 'utf8');
    fs.writeFileSync(path.join(taskB2, 'agent-02', 'handoff.md'), '# H2\n', 'utf8');
    fs.writeFileSync(scenB2, JSON.stringify({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n', stdout: jText('s45c_1', 'batch 1 done') },
        { exitCode: 0, stdout: jText('s45c_2', 'Batch 2 prose only with no edits.') },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    }), 'utf8');
    const rB2 = runRunner(['run', '--cwd', repoB2, '--task', 'S45C-B2PROSE', '--retry-delay-ms', '10'], envB2);
    assert.equal(rB2.exitCode, 1, JSON.stringify(rB2.json));
    assert.equal(rB2.json.agents['agent-01'].status, 'INCOMPLETE_NO_CHANGES', 'Batch 2 prose-only exit 0 must NOT pass as READY');
    runRunner(['cleanup-worktrees', '--cwd', repoB2, '--task', 'S45C-B2PROSE', '--delete-branches'], envB2);
    console.log('PASS S45: F-15 self_test_cmd repair loop (model_switch=3, repGuard blocks READY) & F-16 Batch 2+ prose-only guard');
  }

  // S46: F-17 REPLAN switching dual <-> single re-initializes model-registry.json and allows Phase 2 run at rework_count === 3
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S46-REPLAN-MODE');
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 1;\n' }],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    });
    assert.equal(runRunner(['run', '--cwd', t.repoDir, '--task', 'S46-REPLAN-MODE', '--retry-delay-ms', '10'], t.env).exitCode, 0);
    assert.equal(readModelRegistry(t.taskDir).mode, 'dual');

    // Set rework_count === max_rework (3)
    const stFile = path.join(t.taskDir, 'state.json');
    const st = JSON.parse(fs.readFileSync(stFile, 'utf8'));
    st.rework_count = 3;
    st.max_rework = 3;
    fs.writeFileSync(stFile, JSON.stringify(st, null, 2), 'utf8');

    // Switch ownership.json to single mode and REPLAN
    const ownPath = path.join(t.taskDir, 'ownership.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      mode: 'single',
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
    }, null, 2), 'utf8');
    const rRpSingle = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S46-REPLAN-MODE', '--decision', 'REPLAN'], t.env);
    assert.equal(rRpSingle.exitCode, 0, JSON.stringify(rRpSingle.json));
    const regSingle = readModelRegistry(t.taskDir);
    assert.equal(regSingle.mode, 'single', 'REPLAN must re-init model-registry.json to single mode');
    assert.ok(regSingle.agents['agent-01'] && !regSingle.agents['agent-02']);

    // Phase 2 run after REPLAN MUST succeed even when rework_count === 3!
    spawnSync('git', ['checkout', '--', 'src/a1.js', 'src/a2.js'], { cwd: t.repoDir, shell: false });
    t.setScenario({
      'agent-01': [{ exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 46;\n' }],
    });
    const rPostReplan = runRunner(['run', '--cwd', t.repoDir, '--task', 'S46-REPLAN-MODE', '--retry-delay-ms', '10'], t.env);
    assert.equal(rPostReplan.exitCode, 0, JSON.stringify(rPostReplan.json));
    assert.ok(fs.readFileSync(path.join(t.repoDir, 'src', 'a1.js'), 'utf8').includes('46'));

    // Switch back to dual mode and REPLAN
    fs.writeFileSync(ownPath, JSON.stringify({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    }, null, 2), 'utf8');
    const rRpDual = runRunner(['eval-update', '--cwd', t.repoDir, '--task', 'S46-REPLAN-MODE', '--decision', 'REPLAN'], t.env);
    assert.equal(rRpDual.exitCode, 0, JSON.stringify(rRpDual.json));
    const regDual = readModelRegistry(t.taskDir);
    assert.equal(regDual.mode, 'dual', 'REPLAN must re-init model-registry.json back to dual mode');
    assert.ok(regDual.agents['agent-01'] && regDual.agents['agent-02']);
    t.cleanup();
    console.log('PASS S46: F-17 REPLAN dual<->single re-initializes model-registry.json & allows Phase 2 run at rework_count=3');
  }

  // S47: F-18 resetWorktreeToCheckpoint preserves untracked file on archive failure & F-22 recovery.md reflects post-reset state
  {
    const repoDir = path.join(tmpRoot, 'repo-S47-RESET-REC');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    const scenFile = path.join(tmpRoot, 'scen-S47.json');
    const evFile = path.join(tmpRoot, 'ev-S47.jsonl');
    const env = { OPENCODE_BIN: mockBin, MOCK_SCENARIO_FILE: scenFile, MOCK_EVENTS_FILE: evFile };
    const ownPath = path.join(tmpRoot, 'own-S47.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/new-a1.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2.js'] },
    }, null, 2), 'utf8');
    const ifPath = path.join(tmpRoot, 'if-S47.md');
    fs.writeFileSync(ifPath, '# Interfaces\n', 'utf8');
    assert.equal(runRunner(['init', '--cwd', repoDir, '--task', 'S47-RESET-REC', '--ownership', ownPath, '--interfaces', ifPath, '--frozen-files', 'src/contract.js'], env).exitCode, 0);
    const taskDir = path.join(repoDir, '.duo-loop', 'S47-RESET-REC');
    fs.writeFileSync(path.join(taskDir, 'spec.md'), '# Spec\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# H1\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-02', 'handoff.md'), '# H2\n', 'utf8');

    // Pre-create a DIRECTORY at archive target path so copyFileSync fails with EISDIR/EPERM!
    const archiveCollision = path.join(taskDir, 'agent-01', 'iter-01', 'failed-untracked-1', 'src', 'new-a1.js');
    fs.mkdirSync(archiveCollision, { recursive: true });

    fs.writeFileSync(scenFile, JSON.stringify({
      'agent-01': [
        { exitCode: 1, stderr: 'HTTP 404 model not found', editFile: 'src/new-a1.js', editContent: 'export const keepMe = 47;\n' },
        { exitCode: 1, stderr: 'SyntaxError: stop without overwriting preserved file' },
      ],
      'agent-02': [{ exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' }],
    }), 'utf8');
    const r = runRunner(['run', '--cwd', repoDir, '--task', 'S47-RESET-REC', '--retry-delay-ms', '10'], env);
    assert.equal(r.exitCode, 1, JSON.stringify(r.json));
    const recoveryText = fs.readFileSync(path.join(taskDir, 'agent-01', 'iter-01', 'recovery.md'), 'utf8');
    assert.ok(recoveryText.includes('Archive copy failed') || recoveryText.includes('Reset Warnings'), `Expected archive failure warning in recovery.md:\n${recoveryText}`);
    assert.ok(!/preserve\s+partial\s+edits/i.test(recoveryText), `recovery.md must reflect post-reset state, not instruct preserving reset edits:\n${recoveryText}`);
    // Verify the file in the worktree survived reset because archive failed (fallback call did NOT touch it)!
    const wtA1 = r.json.agents['agent-01'].worktree_dir;
    assert.ok(fs.existsSync(path.join(wtA1, 'src', 'new-a1.js')), 'Untracked file must be preserved when archive copy fails');
    assert.ok(fs.readFileSync(path.join(wtA1, 'src', 'new-a1.js'), 'utf8').includes('keepMe = 47'));
    runRunner(['cleanup-worktrees', '--cwd', repoDir, '--task', 'S47-RESET-REC', '--delete-branches'], env);
    console.log('PASS S47: F-18 untracked file preserved on archive failure & F-22 recovery.md reflects post-reset state');
  }

  // S48: F-33 fallback_queue keeps primary 404 hard-disabled & respects cooldown on QUEUE_EXHAUSTED
  {
    const qDir = path.join(tmpRoot, 's48-queue');
    fs.mkdirSync(qDir, { recursive: true });
    initModelRegistry(qDir, {
      primaries: { 'agent-01': A1_PRIMARY, 'agent-02': A2_PRIMARY },
      availableModelsList: [A1_PRIMARY, A2_PRIMARY, QUEUE_MODELS[0]],
    });
    // Primary agent-01 hits 404 (MODEL_UNAVAILABLE) -> gets QUEUE_MODELS[0]
    const rA1 = await reserveNextFallbackModel(qDir, 'agent-01', { failedModel: A1_PRIMARY, failureCategory: 'MODEL_UNAVAILABLE', failureReason: '404' });
    assert.equal(rA1.ok, true);
    // Reset with cooldownMs: 0 -> primary 404 MUST remain hard-disabled (active_model stays QUEUE_MODELS[0])!
    await resetModelsForNewIteration(qDir, ['agent-01'], [A1_PRIMARY, A2_PRIMARY, QUEUE_MODELS[0]], { keepActiveModel: false, cooldownMs: 0 });
    assert.equal(readModelRegistry(qDir).agents['agent-01'].active_model, QUEUE_MODELS[0], 'Hard-unavailable primary 404 must NOT reset when cooldownMs=0');

    // Primary agent-02 hits 429 while queue is empty -> QUEUE_EXHAUSTED; cooldownMs: 600000 must still be respected!
    const rA2 = await reserveNextFallbackModel(qDir, 'agent-02', { failedModel: A2_PRIMARY, failureCategory: 'RATE_LIMIT', failureReason: '429' });
    assert.equal(rA2.ok, false);
    assert.equal(rA2.exhausted, true);
    assert.equal(readModelRegistry(qDir).agents['agent-02'].status, 'QUEUE_EXHAUSTED');
    await resetModelsForNewIteration(qDir, ['agent-02'], [A1_PRIMARY, A2_PRIMARY, QUEUE_MODELS[0]], { keepActiveModel: false, cooldownMs: 600000 });
    const regAfter = readModelRegistry(qDir);
    assert.equal(regAfter.agents['agent-02'].status, 'QUEUE_EXHAUSTED', 'QUEUE_EXHAUSTED must NOT bypass active primary cooldown');
    assert.ok(regAfter.history.some((h) => h.agent_id === 'agent-02' && h.event === 'PRIMARY_IN_COOLDOWN_KEPT_FALLBACK'));
    console.log('PASS S48: F-33 primary 404 stays hard-disabled & QUEUE_EXHAUSTED respects cooldown');
  }

  // S49: context-enricher blocks .env/.pem, rejects truncated stream EOF without done:true, blocks non-loopback OLLAMA_HOST, rejects non-string entry_files
  {
    const enDir = path.join(tmpRoot, 's49-enrich');
    fs.mkdirSync(enDir, { recursive: true });
    fs.writeFileSync(path.join(enDir, '.env'), 'SECRET_ENV_VAL=topsecret99999\n', 'utf8');
    fs.writeFileSync(path.join(enDir, 'cert.pem'), '-----BEGIN PRIVATE KEY-----\nSECRET_PEM_999\n-----END PRIVATE KEY-----\n', 'utf8');
    fs.writeFileSync(path.join(enDir, 'ok.js'), 'export const safe = 1;\n', 'utf8');

    let streamMode = 'truncate';
    let seenBodies = '';
    const enServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3:4b-instruct' }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/chat') {
        let body = '';
        req.on('data', (c) => { body += c.toString('utf8'); });
        req.on('end', () => {
          seenBodies += body;
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          if (streamMode === 'truncate') {
            res.end(JSON.stringify({ message: { content: '{"summary":"partial' }, done: false }) + '\n');
          } else {
            const payload = JSON.stringify({
              summary: 'Safe only',
              interfaces_and_dependencies: ['none'],
              constraints_risks_unknowns: ['none'],
              suggested_split_hints: ['ok.js'],
            });
            res.end(JSON.stringify({ message: { content: payload }, done: true, done_reason: 'stop' }) + '\n');
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => enServer.listen(0, '127.0.0.1', resolve));
    const enUrl = `http://127.0.0.1:${enServer.address().port}`;
    try {
      const { enrichTaskContext, checkOllamaStatus } = await import(new URL('../../../context-enricher/server.mjs', import.meta.url).href);

      // 1. Non-loopback OLLAMA_HOST blocked by default
      const prevAllow = process.env.OLLAMA_ALLOW_REMOTE_HOST;
      delete process.env.OLLAMA_ALLOW_REMOTE_HOST;
      const remoteStatus = await checkOllamaStatus({ host: 'http://example.com:11434' });
      assert.equal(remoteStatus.ok, false);
      assert.match(String(remoteStatus.error || ''), /Non-loopback/i);
      if (prevAllow !== undefined) process.env.OLLAMA_ALLOW_REMOTE_HOST = prevAllow;

      // 2. Truncated stream EOF without done: true rejected
      streamMode = 'truncate';
      const truncRes = await enrichTaskContext({
        cwd: enDir,
        entryFiles: ['ok.js'],
        host: enUrl,
        model: 'qwen3:4b-instruct',
      });
      assert.equal(truncRes.ok, false, 'Truncated stream without done:true must fail');

      // 3. .env and .pem blocked and never sent to Ollama
      streamMode = 'ok';
      seenBodies = '';
      const secretRes = await enrichTaskContext({
        cwd: enDir,
        entryFiles: ['.env', 'cert.pem', 'ok.js'],
        host: enUrl,
        model: 'qwen3:4b-instruct',
      });
      assert.ok(!seenBodies.includes('topsecret99999'), '.env contents must NEVER be sent to Ollama');
      assert.ok(!seenBodies.includes('SECRET_PEM_999'), 'cert.pem contents must NEVER be sent to Ollama');
      assert.equal(secretRes.ok, true);
      assert.ok(secretRes.skipped?.length >= 2 || secretRes.warnings?.length >= 2 || JSON.stringify(secretRes).toLowerCase().includes('sensitive'));

      // 4. MCP stdio rejects non-string entry_files
      const enricherPath = path.resolve(__dirname, '..', '..', '..', 'context-enricher', 'server.mjs');
      const mcpChild = spawn(process.execPath, [enricherPath], {
        env: { ...process.env, OLLAMA_HOST: enUrl, OLLAMA_MODEL: 'qwen3:4b-instruct' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const responses = [];
      let buf = '';
      mcpChild.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) responses.push(JSON.parse(line));
        }
      });
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'enrich_task_context', arguments: { cwd: enDir, entry_files: [123] } } }) + '\n');
      await new Promise((resolve) => {
        const iv = setInterval(() => { if (responses.some((r) => r.id === 1)) { clearInterval(iv); resolve(); } }, 25);
        setTimeout(() => { clearInterval(iv); resolve(); }, 4000);
      });
      mcpChild.kill();
      assert.equal(responses.find((r) => r.id === 1)?.result?.isError, true, 'Non-string entry_files must return isError: true');
    } finally {
      enServer.close();
    }
    console.log('PASS S49: context-enricher blocks .env/.pem, rejects truncated EOF, blocks non-loopback host, rejects non-string entry_files');
  }

  // S50: Core-First execution profile (~50% Phase 1B core / ~25% A1 / ~25% A2, max 60% by weight, min 20%/lane)
  {
    const cfRepo = path.join(tmpRoot, 'repo-S50');
    fs.mkdirSync(path.join(cfRepo, 'src'), { recursive: true });
    initGitRepo(cfRepo);
    const makeLines = (n) => Array.from({ length: n }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n';

    // Balanced 50/25/25 by weight: core=(100+400)+(100+400)=1000, a1=(100+150)+(100+150)=500, a2=(100+150)+(100+150)=500
    fs.writeFileSync(path.join(cfRepo, 'src/core1.js'), makeLines(400), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/core2.js'), makeLines(400), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a1a.js'), makeLines(150), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a1b.js'), makeLines(150), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a2a.js'), makeLines(150), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a2b.js'), makeLines(150), 'utf8');
    spawnSync('git', ['add', '.'], { cwd: cfRepo });
    spawnSync('git', ['commit', '-m', 'core-first baseline'], { cwd: cfRepo });

    // Validation negatives
    const frozenCore = ['src/core1.js', 'src/core2.js'];
    assert.equal(validateOwnershipManifest({
      execution_profile: 'turbo',
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1a.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2a.js'] },
    }, frozenCore).ok, false, 'Invalid execution_profile must be rejected');

    assert.equal(validateOwnershipManifest({
      mode: 'single',
      execution_profile: 'core-first',
      phase1b_core_files: frozenCore,
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1a.js'] },
    }, frozenCore).ok, false, 'core-first + mode:single must be rejected');

    assert.equal(validateOwnershipManifest({
      phase1b_core_files: frozenCore,
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1a.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2a.js'] },
    }, frozenCore).ok, false, 'phase1b_core_files without execution_profile:core-first must be rejected');

    assert.equal(validateOwnershipManifest({
      execution_profile: 'core-first',
      phase1b_core_files: [],
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1a.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2a.js'] },
    }, frozenCore).ok, false, 'core-first with empty phase1b_core_files must be rejected');

    assert.equal(validateOwnershipManifest({
      execution_profile: 'core-first',
      phase1b_core_files: ['src/core1.js', 'src/core2.js'],
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1a.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2a.js'] },
    }, ['src/core1.js']).ok, false, 'phase1b_core_files missing from frozen_files must be rejected');

    assert.equal(validateOwnershipManifest({
      execution_profile: 'core-first',
      phase1b_core_files: frozenCore,
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/core1.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2a.js'] },
    }, frozenCore).ok, false, 'agent overlapping phase1b_core_files must be rejected');

    // Digest backwards-compat & sensitivity
    const fullOwn = validateOwnershipManifest({
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1a.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2a.js'] },
    }, frozenCore);
    assert.equal(fullOwn.normalized.execution_profile, undefined, 'full-swarm normalized omits execution_profile for digest compat');

    const cfOwn = validateOwnershipManifest({
      execution_profile: 'core-first',
      phase1b_core_files: frozenCore,
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1a.js', 'src/a1b.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2a.js', 'src/a2b.js'] },
    }, frozenCore);
    assert.equal(cfOwn.ok, true, JSON.stringify(cfOwn.errors));
    const cfOwnAlt = validateOwnershipManifest({
      execution_profile: 'core-first',
      phase1b_core_files: ['src/core1.js'],
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1a.js', 'src/a1b.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2a.js', 'src/a2b.js'] },
    }, frozenCore);
    assert.notEqual(computeOwnershipDigest(cfOwn.normalized), computeOwnershipDigest(cfOwnAlt.normalized), 'digest must seal phase1b_core_files');

    // Weight guard: 50/25/25 BALANCED
    const wlBal = evaluateSwarmWorkload(cfRepo, null, cfOwn.normalized);
    assert.equal(wlBal.ok, true);
    assert.equal(wlBal.blocked, false);
    assert.equal(wlBal.status, 'BALANCED');
    assert.equal(wlBal.execution_profile, 'core-first');
    assert.equal(wlBal.phase1b_core.share_pct, 50);
    assert.equal(wlBal.lanes['agent-01'].share_pct, 25);
    assert.equal(wlBal.lanes['agent-02'].share_pct, 25);

    // Weight guard: 57/22/21 -> WARN (core = 1140, a1 = 430, a2 = 430, total = 2000)
    fs.writeFileSync(path.join(cfRepo, 'src/core1.js'), makeLines(540), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/core2.js'), makeLines(400), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a1a.js'), makeLines(115), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a1b.js'), makeLines(115), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a2a.js'), makeLines(115), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a2b.js'), makeLines(115), 'utf8');
    const wlWarn = evaluateSwarmWorkload(cfRepo, null, cfOwn.normalized);
    assert.equal(wlWarn.ok, true);
    assert.equal(wlWarn.status, 'WARN');
    assert.ok(wlWarn.warnings.some((w) => /phase1b_core/i.test(w)));

    // Weight guard: 65% core -> CORE_TAKEOVER_BLOCKED (core = 1300, a1 = 350, a2 = 350, total = 2000)
    fs.writeFileSync(path.join(cfRepo, 'src/core1.js'), makeLines(700), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a1a.js'), makeLines(75), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a1b.js'), makeLines(75), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a2a.js'), makeLines(75), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a2b.js'), makeLines(75), 'utf8');
    const wlBlock = evaluateSwarmWorkload(cfRepo, null, cfOwn.normalized);
    assert.equal(wlBlock.ok, false);
    assert.equal(wlBlock.blocked, true);
    assert.equal(wlBlock.status, 'CORE_TAKEOVER_BLOCKED');
    const wlOver = evaluateSwarmWorkload(cfRepo, null, cfOwn.normalized, { allowImbalanced: true });
    assert.equal(wlOver.ok, true);
    assert.equal(wlOver.overridden, true);
    assert.equal(wlOver.status, 'OVERRIDDEN');

    // Weight guard: core=50%, a1=40%, a2=10% -> blocked because a2 < 20%
    fs.writeFileSync(path.join(cfRepo, 'src/core1.js'), makeLines(400), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/core2.js'), makeLines(400), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a1a.js'), makeLines(300), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a1b.js'), makeLines(300), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a2a.js'), makeLines(0), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a2b.js'), makeLines(0), 'utf8');
    const wlSkew = evaluateSwarmWorkload(cfRepo, null, cfOwn.normalized);
    assert.equal(wlSkew.ok, false);
    assert.equal(wlSkew.blocked, true);
    assert.ok(wlSkew.errors.some((e) => /agent-02.*min 20%/i.test(e)));

    // Restore balanced 50/25/25 & verify cross-lane import stays non-waivable
    fs.writeFileSync(path.join(cfRepo, 'src/a1a.js'), makeLines(150) + "import './a2a.js';\n", 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a1b.js'), makeLines(150), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a2a.js'), makeLines(150), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/a2b.js'), makeLines(150), 'utf8');
    const wlCross = evaluateSwarmWorkload(cfRepo, null, cfOwn.normalized, { allowImbalanced: true });
    assert.equal(wlCross.ok, false);
    assert.equal(wlCross.status, 'CROSS_LANE_IMPORT');

    // Clean balanced baseline + end-to-end init, plan-check, and frozen core violation check
    fs.writeFileSync(path.join(cfRepo, 'src/a1a.js'), makeLines(150), 'utf8');
    spawnSync('git', ['add', '.'], { cwd: cfRepo });
    spawnSync('git', ['commit', '-m', 'restore balanced core-first'], { cwd: cfRepo });
    const cfTaskDir = path.join(cfRepo, '.duo-loop', 'S50-CF');
    fs.mkdirSync(path.join(cfTaskDir, 'agent-01'), { recursive: true });
    fs.mkdirSync(path.join(cfTaskDir, 'agent-02'), { recursive: true });
    const cfOwnPath = path.join(cfTaskDir, 'ownership.json');
    fs.writeFileSync(cfOwnPath, JSON.stringify({
      execution_profile: 'core-first',
      phase1b_core_files: frozenCore,
      'agent-01': { primary_model: A1_PRIMARY, editable_files: ['src/a1a.js', 'src/a1b.js'] },
      'agent-02': { primary_model: A2_PRIMARY, editable_files: ['src/a2a.js', 'src/a2b.js'] },
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(cfTaskDir, 'interfaces.md'), '# Shared Interfaces\n\n## Core Exports\n- core1.js and core2.js expose frozen constants for both lanes.\n', 'utf8');
    fs.writeFileSync(path.join(cfTaskDir, 'spec.md'), [
      '# Spec: S50-CF',
      '## Objective',
      'Verify Core-First execution profile with 50% Phase 1B core and 25% per OpenCode lane.',
      '## Architecture & Data Flow',
      'Phase 1B commits frozen phase1b_core_files before Agent 01 and Agent 02 run in parallel.',
      '## Phase 1B Foundation Blueprint',
      'Core modules src/core1.js and src/core2.js implemented fully; leaf lane stubs ready.',
      '## Scope Control',
      'Frozen files: src/core1.js, src/core2.js. Editable files listed in ownership.json.',
      '## Risks & Edge Cases',
      'Risk: Helium-family self-review bias mitigated by direct Phase 3A and 3B core audits.',
      '## Acceptance Criteria',
      '- [ ] AC-1: Balanced 50/25/25 split passes plan-check and Phase 2 edits stay in lane.',
      '## Verification Commands',
      '- `node --check src/core1.js`',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(cfTaskDir, 'agent-01', 'handoff.md'), '# Agent 01 Handoff\n\nImplement leaf files src/a1a.js and src/a1b.js strictly without touching frozen core files.\n', 'utf8');
    fs.writeFileSync(path.join(cfTaskDir, 'agent-02', 'handoff.md'), '# Agent 02 Handoff\n\nImplement leaf files src/a2a.js and src/a2b.js strictly without touching frozen core files.\n', 'utf8');

    const cfInit = runRunner([
      'init', '--cwd', cfRepo, '--task', 'S50-CF',
      '--ownership', cfOwnPath, '--interfaces', path.join(cfTaskDir, 'interfaces.md'),
      '--frozen-files', frozenCore.join(','), '--strict-plan',
    ], { OPENCODE_BIN: mockBin });
    assert.equal(cfInit.exitCode, 0, JSON.stringify(cfInit.json));
    assert.equal(cfInit.json.execution_profile, 'core-first');
    assert.deepEqual(cfInit.json.phase1b_core_files, frozenCore);
    assert.equal(cfInit.json.workload.phase1b_core.share_pct, 50);

    // evaluatePlanQuality blocks empty core file
    const savedCore1 = fs.readFileSync(path.join(cfRepo, 'src/core1.js'), 'utf8');
    fs.writeFileSync(path.join(cfRepo, 'src/core1.js'), '', 'utf8');
    const pqEmpty = evaluatePlanQuality(cfRepo, 'S50-CF');
    assert.equal(pqEmpty.ok, false);
    assert.ok(pqEmpty.errors.some((e) => /core1\.js.*non-empty/i.test(e)));
    fs.writeFileSync(path.join(cfRepo, 'src/core1.js'), savedCore1, 'utf8');

    // Run mock swarm editing a frozen core file -> exit 3 (SCOPE_VIOLATION)
    const cfScenarioBad = path.join(tmpRoot, 's50-bad.json');
    const cfEventsBad = path.join(tmpRoot, 's50-bad-events.jsonl');
    fs.writeFileSync(cfScenarioBad, JSON.stringify({
      'agent-01': [{ forceEditFile: 'src/core1.js', forceEditContent: '// tampered core\n', exitCode: 0 }],
      'agent-02': [{ editFile: 'src/a2a.js', appendContent: '// a2 ok\n', exitCode: 0 }],
    }), 'utf8');
    const cfRunBad = runRunner(['run', '--cwd', cfRepo, '--task', 'S50-CF', '--agents', 'all', '--batch-mode', 'off'], {
      OPENCODE_BIN: mockBin,
      MOCK_SCENARIO_FILE: cfScenarioBad,
      MOCK_EVENTS_FILE: cfEventsBad,
    });
    assert.equal(cfRunBad.exitCode, 3, JSON.stringify(cfRunBad.json));
    assert.equal(cfRunBad.json.status, 'SCOPE_VIOLATION');

    // Clean happy-path Core-First run on fresh task -> READY & INTEGRATED
    const cfOkDir = path.join(cfRepo, '.duo-loop', 'S50-OK');
    fs.mkdirSync(path.join(cfOkDir, 'agent-01'), { recursive: true });
    fs.mkdirSync(path.join(cfOkDir, 'agent-02'), { recursive: true });
    const cfOkOwn = path.join(cfOkDir, 'ownership.json');
    fs.copyFileSync(cfOwnPath, cfOkOwn);
    fs.copyFileSync(path.join(cfTaskDir, 'interfaces.md'), path.join(cfOkDir, 'interfaces.md'));
    fs.copyFileSync(path.join(cfTaskDir, 'spec.md'), path.join(cfOkDir, 'spec.md'));
    fs.copyFileSync(path.join(cfTaskDir, 'agent-01', 'handoff.md'), path.join(cfOkDir, 'agent-01', 'handoff.md'));
    fs.copyFileSync(path.join(cfTaskDir, 'agent-02', 'handoff.md'), path.join(cfOkDir, 'agent-02', 'handoff.md'));
    const cfOkInit = runRunner([
      'init', '--cwd', cfRepo, '--task', 'S50-OK',
      '--ownership', cfOkOwn, '--interfaces', path.join(cfOkDir, 'interfaces.md'),
      '--frozen-files', frozenCore.join(','), '--strict-plan',
    ], { OPENCODE_BIN: mockBin });
    assert.equal(cfOkInit.exitCode, 0, JSON.stringify(cfOkInit.json));

    const cfScenarioOk = path.join(tmpRoot, 's50-ok.json');
    const cfEventsOk = path.join(tmpRoot, 's50-ok-events.jsonl');
    fs.writeFileSync(cfScenarioOk, JSON.stringify({
      'agent-01': [{ editFile: 'src/a1a.js', appendContent: '// a1 leaf ok\n', exitCode: 0 }],
      'agent-02': [{ editFile: 'src/a2a.js', appendContent: '// a2 leaf ok\n', exitCode: 0 }],
    }), 'utf8');
    const cfRunOk = runRunner(['run', '--cwd', cfRepo, '--task', 'S50-OK', '--agents', 'all', '--batch-mode', 'off'], {
      OPENCODE_BIN: mockBin,
      MOCK_SCENARIO_FILE: cfScenarioOk,
      MOCK_EVENTS_FILE: cfEventsOk,
    });
    assert.equal(cfRunOk.exitCode, 0, JSON.stringify(cfRunOk.json));
    assert.equal(cfRunOk.json.integration.passed, true);
    console.log('PASS S50: Core-First profile (50/25/25 guard, 55% warn, 60% hard cap, min 20%/lane, frozen core exit 3, clean integration)');
  }

  // S51: Optional OCR delegate-only doctor checks (OCR_BIN no-fallback) & v3.5 audit-report/findings compatibility
  {
    const s51Repo = path.join(tmpRoot, 'repo-S51');
    fs.mkdirSync(path.join(s51Repo, 'src'), { recursive: true });
    initGitRepo(s51Repo);

    const makeMockOcr = (name, versionText, exitCode) => {
      const jsPath = path.join(tmpRoot, `mock_ocr_${name}.mjs`);
      const body = [
        "const args = process.argv.slice(2);",
        "if (args[0] === '--version') {",
        ...(versionText ? [`  process.stdout.write(${JSON.stringify(versionText + '\n')});`] : []),
        `  process.exit(${exitCode});`,
        "}",
        "process.exit(1);",
      ].join('\n');
      fs.writeFileSync(jsPath, body + '\n', 'utf8');
      if (IS_WIN) {
        const shim = path.join(tmpRoot, `mock_ocr_${name}.cmd`);
        fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
        return shim;
      }
      const sh = path.join(tmpRoot, `mock_ocr_${name}.sh`);
      fs.writeFileSync(sh, `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
      fs.chmodSync(sh, 0o755);
      return sh;
    };

    const missingOcrPath = path.join(tmpRoot, IS_WIN ? 'does-not-exist-ocr.cmd' : 'does-not-exist-ocr.sh');
    const ocrOkBin = makeMockOcr('ok', 'ocr v1.15.2', 0);
    const ocrErrBin = makeMockOcr('err', '', 1);

    // T1 (S51-OCR-MISSING): explicit OCR_BIN pointing to nonexistent path never falls back to PATH
    const dMissing = runRunner(['doctor', '--cwd', s51Repo, '--skip-ollama'], {
      OPENCODE_BIN: mockBin,
      OCR_BIN: missingOcrPath,
    });
    assert.equal(dMissing.exitCode, 0, JSON.stringify(dMissing.json));
    assert.equal(dMissing.json.ready, true);
    assert.equal(dMissing.json.ocr.ok, true);
    assert.equal(dMissing.json.ocr.optional, true);
    assert.equal(dMissing.json.ocr.available, false);
    assert.equal(dMissing.json.ocr.cli_path, null);
    assert.equal(dMissing.json.ocr.version, null);
    assert.equal(dMissing.json.ocr.delegate_ready, false);
    assert.equal(dMissing.json.ocr.mode, 'delegate-only');
    assert.ok(typeof dMissing.json.ocr.note === 'string' && dMissing.json.ocr.note.length > 0);

    // T2 (S51-OCR-OK): mocked ocr returning version
    const dOk = runRunner(['doctor', '--cwd', s51Repo, '--skip-ollama'], {
      OPENCODE_BIN: mockBin,
      OCR_BIN: ocrOkBin,
    });
    assert.equal(dOk.exitCode, 0, JSON.stringify(dOk.json));
    assert.equal(dOk.json.ready, true);
    assert.equal(dOk.json.ocr.optional, true);
    assert.equal(dOk.json.ocr.available, true);
    assert.equal(dOk.json.ocr.version, 'ocr v1.15.2');
    assert.equal(dOk.json.ocr.mode, 'delegate-only');
    assert.equal(dOk.json.ocr.delegate_ready, dOk.json.ocr.git_ok);
    if (dOk.json.ocr.delegate_ready) assert.equal(dOk.json.ocr.note, null);

    // T3 (S51-OCR-ERR): mocked ocr exiting 1 on --version never blocks doctor
    const dErr = runRunner(['doctor', '--cwd', s51Repo, '--skip-ollama'], {
      OPENCODE_BIN: mockBin,
      OCR_BIN: ocrErrBin,
    });
    assert.equal(dErr.exitCode, 0, JSON.stringify(dErr.json));
    assert.equal(dErr.json.ready, true);
    assert.equal(dErr.json.ocr.optional, true);
    assert.equal(dErr.json.ocr.available, true);
    assert.equal(dErr.json.ocr.version, null);
    assert.equal(dErr.json.ocr.delegate_ready, false);
    assert.equal(dErr.json.ocr.mode, 'delegate-only');
    assert.ok(typeof dErr.json.ocr.note === 'string' && dErr.json.ocr.note.length > 0);

    // T4 (S51-AUDIT-LEGACY): audit-check passes with legacy minimal audit-report.md
    const tLeg = setupSwarm(tmpRoot, mockBin, 'S51-LEGACY');
    const legVerify = runRunner(['verify', '--cwd', tLeg.repoDir, '--task', 'S51-LEGACY', '--cmd', 'node -e "process.exit(0)"'], tLeg.env);
    assert.equal(legVerify.exitCode, 0, JSON.stringify(legVerify.json));
    const legIterDir = path.join(tLeg.taskDir, 'iter-01');
    fs.writeFileSync(path.join(legIterDir, 'audit-report.md'), '# Audit Report\n\nLegacy minimal report.\n', 'utf8');
    fs.writeFileSync(path.join(legIterDir, 'findings.md'), [
      '# Audit Findings',
      '',
      '| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '',
    ].join('\n'), 'utf8');
    const legAc = runRunner(['audit-check', '--cwd', tLeg.repoDir, '--task', 'S51-LEGACY'], tLeg.env);
    assert.equal(legAc.exitCode, 0, JSON.stringify(legAc.json));
    assert.equal(legAc.json.status, 'AUDIT_VALID');

    // T5 (S51-AUDIT-V35-OCR): audit-check passes with new compact audit-report.md and normalized 7-column findings.md
    const tNew = setupSwarm(tmpRoot, mockBin, 'S51-NEW');
    const newVerify = runRunner(['verify', '--cwd', tNew.repoDir, '--task', 'S51-NEW', '--cmd', 'node -e "process.exit(0)"'], tNew.env);
    assert.equal(newVerify.exitCode, 0, JSON.stringify(newVerify.json));
    const newIterDir = path.join(tNew.taskDir, 'iter-01');
    fs.writeFileSync(path.join(newIterDir, 'audit-report.md'), [
      '# Audit Report: S51-NEW — Iteration 01',
      '',
      '## Summary',
      '- Audited dual-lane result with optional OCR delegation lens and EGM drift check.',
      '',
      '## Coverage & Audit Lens',
      '- `ocr_mode`: `delegate`',
      '- `ocr_skip_reason`: `none`',
      '- `preview_mode`: `range`',
      '- `total_files`: `2` | `reviewed_files`: `2` | `skipped_files`: `0` | `coverage_rate`: `100%`',
      '- `skipped_details`: `none`',
      '- `core_first_files_audited`: `none`',
      '',
      '## Spec & Interface Drift',
      '| Artifact / Contract | Status | Code Location | Notes / Linked `F-xx` |',
      '| :--- | :--- | :--- | :--- |',
      '| `AC-1` | MATCH | `src/a1.js:1` | Baseline export verified |',
      '',
      '## Material Behavior Changes',
      '- `None`',
      '',
      '## Verification Reference',
      '- `test.log`: `iter-01/test.log` (`PASS`)',
      '- `ownership_sha256`: `MATCH`',
      '- `findings.md`: `1 CRITICAL, 1 MAJOR, 1 MINOR, 1 INFO`',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(newIterDir, 'findings.md'), [
      '# Audit Findings: S51-NEW — Iteration 01',
      '',
      '| ID | Severity | Status | Lane | Location (`file:line`) | Description | Evidence / Repro |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-01 | CRITICAL | OPEN | agent-01 | `src/a1.js:1` | Guard check missing | Verified `node -e` returned exit 1 on empty payload |',
      '| F-02 | MAJOR | OPEN | agent-01 | `src/a1.js:1` | Edge case mismatch | Assert expected `ok: true`, actual returned `false` |',
      '| F-03 | MINOR | OPEN | agent-02 | `src/a2.js:1` | Naming drift note | Export `a2` differs from `spec.md` prose summary |',
      '| F-04 | INFO | OPEN | agent-02 | `src/a2.js:1` | Style observation | Line uses `export const a2` without JSDoc header |',
    ].join('\n'), 'utf8');
    const newAc = runRunner(['audit-check', '--cwd', tNew.repoDir, '--task', 'S51-NEW'], tNew.env);
    assert.equal(newAc.exitCode, 0, JSON.stringify(newAc.json));
    assert.equal(newAc.json.status, 'AUDIT_VALID');

    console.log('PASS S51: OCR delegate-only doctor checks (missing/ok/err, OCR_BIN no-fallback) & legacy/v3.5 audit-report compatibility');
  }

  // S52 (v3.6.0 T1): Smart Timeout Preservation keeps valid syntax-clean edits on TIMEOUT (reset=false)
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S52-SMART-PRESERVE');
    t.setScenario({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 52;\n', editBeforeSleep: true, sleepMs: 5000 },
        { exitCode: 0, stdout: jText('s52_a1_fb', 'verified preserved valid edit without rewrite') },
      ],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' },
      ],
    });
    const res = runRunner([
      'run', '--cwd', t.repoDir, '--task', 'S52-SMART-PRESERVE',
      '--timeout-sec', '2', '--stall-timeout-sec', '0', '--retry-delay-ms', '10', '--allow-no-change',
    ], t.env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    assert.equal(res.json.agents['agent-01'].checkpoint_resets, 0, 'Valid edits on TIMEOUT must NOT reset worktree');
    const recoveryMd = fs.readFileSync(path.join(t.taskDir, 'agent-01', 'iter-01', 'recovery.md'), 'utf8');
    assert.ok(recoveryMd.includes('Smart Timeout Preserved:** `true`'), `Expected Smart Timeout Preserved in recovery.md:\n${recoveryMd}`);
    assert.ok(fs.readFileSync(path.join(t.repoDir, 'src', 'a1.js'), 'utf8').includes('52'), 'Preserved edit must survive into final integration');
    t.cleanup();
    console.log('PASS S52 (T1): Smart Timeout Preservation keeps valid edits intact on TIMEOUT');
  }

  // S53 (v3.6.0 T2): TIMEOUT with broken syntax resets cleanly to lastCheckpointSha (reset=true)
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S53-BROKEN-RESET');
    t.setScenario({
      'agent-01': [
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const broken = (;\n', editBeforeSleep: true, sleepMs: 5000 },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 53;\n', stdout: jText('s53_a1_fb', 'cleanly rewritten after reset') },
      ],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' },
      ],
    });
    const res = runRunner([
      'run', '--cwd', t.repoDir, '--task', 'S53-BROKEN-RESET',
      '--timeout-sec', '1', '--stall-timeout-sec', '0', '--retry-delay-ms', '10',
    ], t.env);
    assert.equal(res.exitCode, 0, JSON.stringify(res.json));
    assert.equal(res.json.agents['agent-01'].checkpoint_resets, 1, 'Broken syntax on TIMEOUT must reset to checkpoint');
    const recoveryMd = fs.readFileSync(path.join(t.taskDir, 'agent-01', 'iter-01', 'recovery.md'), 'utf8');
    assert.ok(recoveryMd.includes('Reset Performed:** `true`'), `Expected Reset Performed in recovery.md:\n${recoveryMd}`);
    assert.ok(recoveryMd.includes('Smart Timeout Preserved:** `false`'));
    t.cleanup();
    console.log('PASS S53 (T2): TIMEOUT with broken syntax triggers checkpoint reset');
  }

  // S54 (v3.6.0 T3): Phase-Ordered Auto Batching puts impl (scripts/a.py) before tests (tests/test_a.py) even when test stub has more LOC
  {
    const batchRepo = path.join(tmpRoot, 's54-batch-order');
    fs.mkdirSync(path.join(batchRepo, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(batchRepo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(batchRepo, 'scripts', 'a.py'), Array(20).fill('x = 1').join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(batchRepo, 'tests', 'test_a.py'), Array(80).fill('def test_x(): assert True').join('\n') + '\n', 'utf8');
    const plan = buildBalancedBatches(['tests/test_a.py', 'scripts/a.py'], { repoCwd: batchRepo, batchMode: 'auto' });
    assert.equal(plan.source, 'auto_balanced');
    assert.equal(plan.batches.length, 2);
    assert.deepEqual(plan.batches[0].editable_files, ['scripts/a.py'], 'Impl file MUST be in batch-01');
    assert.deepEqual(plan.batches[1].editable_files, ['tests/test_a.py'], 'Test file MUST be in batch-02');
    console.log('PASS S54 (T3): Phase-Ordered Auto Batching places impl before tests regardless of stub LOC');
  }

  // S55 (v3.6.0 T4): init --overwrite cleans stale runtime artifacts while preserving plan files
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S55-OVERWRITE-CLEAN');
    const staleIterDir = path.join(t.taskDir, 'agent-01', 'iter-01');
    fs.mkdirSync(staleIterDir, { recursive: true });
    fs.writeFileSync(path.join(staleIterDir, 'batch-progress.md'), '# STALE PROGRESS\n', 'utf8');
    fs.writeFileSync(path.join(t.taskDir, 'agent-01', 'model-switch.log'), 'STALE SWITCH LOG\n', 'utf8');
    fs.writeFileSync(path.join(t.taskDir, 'runner', 'peer-context-agent-01.md'), '# STALE PEER\n', 'utf8');
    const ownPath = path.join(t.taskDir, 'ownership.json');
    const ifPath = path.join(t.taskDir, 'interfaces.md');
    // Failed init --overwrite with invalid ownership must NOT wipe stale runtime artifacts
    const badOwnPath = path.join(t.taskDir, 'bad-ownership.json');
    fs.writeFileSync(badOwnPath, JSON.stringify({ 'agent-01': { editable_files: ['src/*.js'] } }), 'utf8');
    const badReinit = runRunner([
      'init', '--overwrite', '--cwd', t.repoDir, '--task', 'S55-OVERWRITE-CLEAN',
      '--ownership', badOwnPath, '--interfaces', ifPath, '--frozen-files', 'src/contract.js',
    ], t.env);
    assert.notEqual(badReinit.exitCode, 0, 'Invalid ownership.json must fail init --overwrite');
    assert.equal(fs.existsSync(path.join(staleIterDir, 'batch-progress.md')), true, 'Failed overwrite must NOT wipe stale batch-progress.md');
    assert.equal(fs.existsSync(path.join(t.taskDir, 'agent-01', 'model-switch.log')), true, 'Failed overwrite must NOT wipe stale model-switch.log');
    assert.equal(fs.existsSync(path.join(t.taskDir, 'runner', 'peer-context-agent-01.md')), true, 'Failed overwrite must NOT wipe stale peer-context');
    fs.unlinkSync(badOwnPath);

    const reinit = runRunner([
      'init', '--overwrite', '--cwd', t.repoDir, '--task', 'S55-OVERWRITE-CLEAN',
      '--ownership', ownPath, '--interfaces', ifPath, '--frozen-files', 'src/contract.js',
    ], t.env);
    assert.equal(reinit.exitCode, 0, JSON.stringify(reinit.json));
    assert.equal(fs.existsSync(path.join(staleIterDir, 'batch-progress.md')), false, 'Stale iter-01/batch-progress.md must be removed');
    assert.equal(fs.existsSync(path.join(t.taskDir, 'agent-01', 'model-switch.log')), false, 'Stale model-switch.log must be removed');
    assert.equal(fs.existsSync(path.join(t.taskDir, 'runner', 'peer-context-agent-01.md')), false, 'Stale peer-context must be removed');
    assert.equal(fs.existsSync(path.join(t.taskDir, 'spec.md')), true, 'spec.md must be preserved');
    assert.equal(fs.existsSync(path.join(t.taskDir, 'interfaces.md')), true, 'interfaces.md must be preserved');
    assert.equal(fs.existsSync(path.join(t.taskDir, 'ownership.json')), true, 'ownership.json must be preserved');
    assert.equal(fs.existsSync(path.join(t.taskDir, 'agent-01', 'handoff.md')), true, 'handoff.md must be preserved');
    t.cleanup();
    console.log('PASS S55 (T4): init --overwrite cleans stale runtime artifacts and preserves plan files');
  }

  // S56 (v3.6.0 T5): Shared FreeUsageLimitError with retryAfterMs > 60s fails fast in swarm (0 retries, 0 switches, all free models cooled)
  {
    const t = setupSwarm(tmpRoot, mockBin, 'S56-FREE-QUOTA-SWARM');
    const quotaPayload = '{"type":"error","error":{"type":"provider.free-limit","message":"Free usage limit reached.","status":429,"response":{"body":"{\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"FreeUsageLimitError\\"}}"},"retryAfterMs":4102000}}\n';
    t.setScenario({
      'agent-01': [
        { exitCode: 1, stderr: '', stdout: quotaPayload },
        { exitCode: 0, editFile: 'src/a1.js', editContent: 'export const a1 = () => 999;\n' },
      ],
      'agent-02': [
        { exitCode: 0, editFile: 'src/a2.js', editContent: 'export const a2 = () => 2;\n' },
      ],
    });
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'S56-FREE-QUOTA-SWARM', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 43, JSON.stringify(res.json));
    assert.equal(res.json.status, 'STOP_ESCALATION');
    assert.equal(res.json.agents['agent-01'].last_category, 'FREE_QUOTA_EXHAUSTED');
    assert.equal(res.json.agents['agent-01'].retry_count, 0, 'Must perform 0 retries');
    assert.equal(res.json.agents['agent-01'].failover_count, 0, 'Must perform 0 model switches');
    const reg = readModelRegistry(t.taskDir);
    assert.ok(reg.cooldowns[A1_PRIMARY]?.cooldown_until, 'Primary free model must be marked with cooldown_until');
    const hy4 = reg.queue.find((q) => q.id === 'opencode/hy4-flash-free');
    assert.equal(hy4.status, 'COOLDOWN_TEMP');
    assert.ok(hy4.cooldown_until, 'Shared free queue models must carry cooldown_until');
    t.cleanup();
    console.log('PASS S56 (T5): Shared FreeUsageLimitError > 60s fails fast (0 retries, 0 switches, cooldown_until set)');
  }

  console.log('\nPASS: All 56 Restricted Parallel Swarm v3.6.0 scenarios succeeded.');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
