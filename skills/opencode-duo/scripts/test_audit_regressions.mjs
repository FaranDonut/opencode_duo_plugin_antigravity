#!/usr/bin/env node
/**
 * test_audit_regressions.mjs — Regression tests covering defects fixed in opencode-duo v3.6.0.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyAttemptFailure,
  extractRawRetryAfterMs,
  redactSecrets,
} from './failover_controller.mjs';
import {
  initModelRegistry,
  markSharedFreeModelsCooldown,
  readModelRegistry,
  reserveNextFallbackModel,
  resetModelsForNewIteration,
} from './fallback_queue.mjs';
import { evaluatePlanQuality, parseFindingsMarkdownWithMeta } from './audit_validator.mjs';
import { runIntegrationGate } from './integration_gate.mjs';
import { auditWorktreeChanges } from './ownership_guard.mjs';
import { runSwarmIteration } from './swarm_coordinator.mjs';
import { buildCmdShimLine } from './utils.mjs';
import { ensureAgentWorktree, removeWorktree } from './worktree_manager.mjs';
import { buildMonitorSnapshot, derivePhase } from '../../../monitor/lib/duo-reader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNNER = path.join(__dirname, 'opencode_runner.mjs');
const PRIMARY = 'opencode/deepseek-v4.1-flash-free';
const SECONDARY = 'opencode/muse-ember-1.1-free';
const IS_WIN = process.platform === 'win32';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS: ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err?.message || String(err) });
    console.error(`FAIL: ${name} -> ${err?.stack || err}`);
  }
}

function makeDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function initGit(repoDir) {
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git('init', '-b', 'feat/audit-reg');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'b.js'), 'export const b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.duo-loop/\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'chore: baseline');
  return git('rev-parse', 'HEAD');
}

function makeMockCli(tmpRoot, scriptBody) {
  const mjs = path.join(tmpRoot, 'mock_cli.mjs');
  fs.writeFileSync(mjs, scriptBody, 'utf8');
  if (IS_WIN) {
    const cmd = path.join(tmpRoot, 'mock_cli.cmd');
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${mjs}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(tmpRoot, 'mock_cli.sh');
  fs.writeFileSync(sh, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mjs}" "$@"\n`, 'utf8');
  fs.chmodSync(sh, 0o755);
  return sh;
}

await test('R1: extractRawRetryAfterMs parses hours & escaped JSON retryAfterMs', () => {
  assert.equal(extractRawRetryAfterMs('retry after 2 hours'), 7_200_000);
  assert.equal(extractRawRetryAfterMs('retry in 1.5h'), 5_400_000);
  assert.equal(extractRawRetryAfterMs('{\\"retryAfterMs\\":4102000}'), 4_102_000);

  const fq = classifyAttemptFailure({
    status: 1,
    timedOut: false,
    stdout: '',
    stderr: 'FreeUsageLimitError body={\\"retryAfterMs\\":4102000}',
    parsedErrors: [],
  });
  assert.equal(fq.category, 'FREE_QUOTA_EXHAUSTED');
  assert.equal(fq.freeQuotaExhausted, true);
  assert.equal(fq.maxRetries, 0);

  const transient = classifyAttemptFailure({
    status: 1,
    timedOut: false,
    stdout: '',
    stderr: 'FreeUsageLimitError: HTTP 429 Too Many Requests',
    parsedErrors: [],
  });
  assert.equal(transient.category, 'RATE_LIMIT');
  assert.equal(transient.maxRetries, 1);
});

await test('R2: fallback_queue case-insensitive reset & explicit cooldown_until remaining_sec', async () => {
  const dir = makeDir('duo-reg-fq-');
  try {
    const init = initModelRegistry(dir, {
      primaries: { 'agent-01': PRIMARY, 'agent-02': SECONDARY },
      availableModelsList: [PRIMARY, SECONDARY, 'opencode/hy4-flash-free'],
    });
    assert.equal(init.ok, true);
    await markSharedFreeModelsCooldown(dir, { failedModel: PRIMARY, rawRetryAfterMs: 3_600_000, reason: 'quota' });
    const regDuring = await resetModelsForNewIteration(dir, ['agent-01'], [PRIMARY.toUpperCase()], { cooldownMs: 60_000 });
    const lastEv = regDuring.history[regDuring.history.length - 1];
    assert.equal(lastEv.event, 'PRIMARY_IN_COOLDOWN_KEPT_FALLBACK');
    assert.ok(lastEv.cooldown_remaining_sec > 3000, `Expected ~3600s remaining, got ${lastEv.cooldown_remaining_sec}`);

    const regForced = await resetModelsForNewIteration(dir, ['agent-01'], [PRIMARY.toUpperCase()], { cooldownMs: 0, forceHardReset: true });
    assert.equal(regForced.agents['agent-01'].active_model, PRIMARY);
  } finally {
    cleanup(dir);
  }
});

await test('R3: audit_validator CLOSED_STATUSES matches runner closed statuses', () => {
  const md = [
    '| ID | Severity | Status | Lane | Location | Description | Evidence |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    '| F-01 | MAJOR | VERIFIED | agent-01 | `src/a.js:1` | fixed | `node --check` exit 0 |',
    '| F-01 | MINOR | WONT_FIX | agent-01 | `src/a.js:1` | dup closed | `node --check` exit 0 |',
    '| F-02 | MAJOR | FALSE_POSITIVE | agent-01 | `src/a.js:1` | invalid | `node --check` exit 0 |',
    '| F-03 | MAJOR | DUPLICATE | agent-01 | `src/a.js:1` | dup | `node --check` exit 0 |',
  ].join('\n');
  const parsed = parseFindingsMarkdownWithMeta(md);
  assert.equal(parsed.findings.get('F-01').status, 'VERIFIED');
  assert.equal(parsed.findings.get('F-02').status, 'FALSE_POSITIVE');
  assert.equal(parsed.findings.get('F-03').status, 'DUPLICATE');
});

await test('R4: opencode_runner --flag=value, help timeout text, and init validates before git tag', () => {
  const dir = makeDir('duo-reg-init-');
  try {
    initGit(dir);
    const help = spawnSync(process.execPath, [RUNNER, 'help'], { encoding: 'utf8', windowsHide: true });
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes('adaptive 300/360 in swarm'));
    assert.ok(help.stdout.includes('verify            --cwd <dir> --task <id> --cmd "<command>" [--timeout-sec 360]'));

    const badInit = spawnSync(process.execPath, [
      RUNNER, 'init', `--cwd=${dir}`, '--task=TAG-TEST', '--tag=should-not-exist', '--frozen-files=src/*.js',
    ], { encoding: 'utf8', windowsHide: true });
    assert.notEqual(badInit.status, 0);
    const tagCheck = spawnSync('git', ['tag', '-l', 'should-not-exist'], { cwd: dir, encoding: 'utf8', windowsHide: true });
    assert.equal(tagCheck.stdout.trim(), '', 'git tag must NOT be created when init validation fails');
  } finally {
    cleanup(dir);
  }
});

await test('R5: legacy retry branch fails fast on FREE_QUOTA_EXHAUSTED (exit 43, no fallback)', () => {
  const dir = makeDir('duo-reg-retry-');
  try {
    initGit(dir);
    const callsFile = path.join(dir, 'calls.json');
    const mock = makeMockCli(dir, `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('mock 2.0'); process.exit(0); }
if (args[0] === 'models') { console.log('${PRIMARY}\\n${SECONDARY}'); process.exit(0); }
const f = ${JSON.stringify(callsFile)};
const calls = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : [];
calls.push(args);
fs.writeFileSync(f, JSON.stringify(calls));
if (calls.length === 1) {
  process.stderr.write('FreeUsageLimitError: HTTP 429 Too Many Requests');
  process.exit(1);
}
process.stderr.write('FreeUsageLimitError: retry after 2 hours');
process.exit(1);
`);
    const env = { ...process.env, OPENCODE_BIN: mock };
    const init = spawnSync(process.execPath, [RUNNER, 'init', '--cwd', dir, '--task', 'LEG-FQ'], { encoding: 'utf8', env, windowsHide: true });
    assert.equal(init.status, 0, init.stdout);
    const handoff = path.join(dir, '.duo-loop', 'LEG-FQ', 'iter-01', 'handoff.md');
    fs.writeFileSync(handoff, '# Handoff\nEdit src/a.js\n', 'utf8');
    const run = spawnSync(process.execPath, [RUNNER, 'run', '--cwd', dir, '--task', 'LEG-FQ', '--prompt-file', handoff, '--retry-delay-ms', '5'], { encoding: 'utf8', env, windowsHide: true });
    assert.equal(run.status, 43, run.stdout);
    const out = JSON.parse(run.stdout);
    assert.equal(out.status, 'STOP_ESCALATION');
    assert.equal(out.failover_category, 'FREE_QUOTA_EXHAUSTED');
    assert.equal(JSON.parse(fs.readFileSync(callsFile, 'utf8')).length, 2, 'Fallback model must NOT be called');
  } finally {
    cleanup(dir);
  }
});

await test('R6: Smart Timeout Preservation allows exit 0 verify with no extra edits (no false INCOMPLETE_NO_CHANGES)', async () => {
  const dir = makeDir('duo-reg-stp-');
  try {
    const baseCommit = initGit(dir);
    const taskId = 'STP-1';
    const taskDir = path.join(dir, '.duo-loop', taskId);
    fs.mkdirSync(path.join(taskDir, 'agent-01'), { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff\nEdit src/a.js.\n', 'utf8');
    const ownership = {
      mode: 'single',
      'agent-01': { primary_model: PRIMARY, editable_files: ['src/a.js'] },
    };
    fs.writeFileSync(path.join(taskDir, 'ownership.json'), JSON.stringify(ownership, null, 2), 'utf8');
    initModelRegistry(taskDir, {
      primaries: { 'agent-01': PRIMARY },
      availableModelsList: [PRIMARY, 'opencode/hy4-flash-free'],
      singleLane: true,
    });
    const callsFile = path.join(dir, 'stp-calls.json');
    const mock = makeMockCli(dir, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const f = ${JSON.stringify(callsFile)};
const calls = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : [];
calls.push(args);
fs.writeFileSync(f, JSON.stringify(calls));
if (calls.length === 1) {
  fs.writeFileSync(path.join(process.cwd(), 'src', 'a.js'), 'export const a = 42;\\n', 'utf8');
  setTimeout(() => process.exit(0), 5000);
} else {
  // Fallback verifies preserved edit and exits 0 with zero extra edits.
  process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_fb', part: { text: 'Verified preserved edit.' } }) + '\\n');
  process.exit(0);
}
`);
    const state = {
      version: '3.6.0', task_id: taskId, cwd: dir, execution_mode: 'swarm', lane_mode: 'single',
      foundation_commit: baseCommit, branch: 'feat/audit-reg', iteration: 0, rework_count: 0,
      frozen_files: [], status: 'INITIALIZED', history: [],
    };
    const stateFile = path.join(taskDir, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
    const res = await runSwarmIteration({
      repoCwd: dir, taskDir, taskId, stateFile, state, opencodePath: mock,
      targetAgents: ['agent-01'], timeoutSec: 1, allowNoChange: false, linkDeps: false,
    });
    assert.equal(res.ok, true, JSON.stringify(res.payload));
    assert.equal(JSON.parse(fs.readFileSync(callsFile, 'utf8')).length, 2, 'Should succeed in 2 calls without spurious repair loop');
    assert.equal(res.payload.agents['agent-01'].repair_count, 0);
  } finally {
    cleanup(dir);
  }
});

await test('R7: Pre-spawn FREE_QUOTA_EXHAUSTED cooldown skips spawning CLI (0 calls, exit 43)', async () => {
  const dir = makeDir('duo-reg-cd-');
  try {
    const baseCommit = initGit(dir);
    const taskId = 'CD-1';
    const taskDir = path.join(dir, '.duo-loop', taskId);
    fs.mkdirSync(path.join(taskDir, 'agent-01'), { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff\nEdit src/a.js.\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'ownership.json'), JSON.stringify({
      mode: 'single', 'agent-01': { primary_model: PRIMARY, editable_files: ['src/a.js'] },
    }), 'utf8');
    initModelRegistry(taskDir, { primaries: { 'agent-01': PRIMARY }, availableModelsList: [PRIMARY], singleLane: true });
    await markSharedFreeModelsCooldown(taskDir, { failedModel: PRIMARY, rawRetryAfterMs: 3_600_000, reason: 'quota' });
    const callsFile = path.join(dir, 'cd-calls.json');
    const mock = makeMockCli(dir, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(callsFile)}, 'CALLED'); process.exit(0);`);
    const state = {
      version: '3.6.0', task_id: taskId, cwd: dir, execution_mode: 'swarm', lane_mode: 'single',
      foundation_commit: baseCommit, branch: 'feat/audit-reg', iteration: 0, rework_count: 0,
      frozen_files: [], status: 'INITIALIZED', history: [],
    };
    const stateFile = path.join(taskDir, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
    const res = await runSwarmIteration({
      repoCwd: dir, taskDir, taskId, stateFile, state, opencodePath: mock,
      targetAgents: ['agent-01'], timeoutSec: 5, linkDeps: false,
    });
    assert.equal(res.exitCode, 43);
    assert.equal(res.payload.agents['agent-01'].last_category, 'FREE_QUOTA_EXHAUSTED');
    assert.equal(fs.existsSync(callsFile), false, 'CLI must not be spawned during active FREE_QUOTA_EXHAUSTED cooldown');
  } finally {
    cleanup(dir);
  }
});

await test('R8: duo-reader dangerLabelMap & swarmAgents telemetry fields', () => {
  for (const s of ['STALL_TIMEOUT', 'AUDIT_ERROR', 'FREE_QUOTA_EXHAUSTED']) {
    const p = derivePhase({ status: s }, null, false, []);
    assert.equal(p.tone, 'danger', `Expected danger tone for ${s}`);
  }
  const dir = makeDir('duo-reg-mon-');
  try {
    const taskDir = path.join(dir, '.duo-loop', 'MON-REG');
    fs.mkdirSync(path.join(taskDir, 'agent-01'), { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'state.json'), JSON.stringify({
      task_id: 'MON-REG', execution_mode: 'swarm', lane_mode: 'single', status: 'STALL_TIMEOUT', iteration: 1,
    }), 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'state.json'), JSON.stringify({
      status: 'STOP_ESCALATION',
      heartbeat_at: '2026-12-26T00:00:10Z',
      grace_extended: true,
      started_at: '2026-12-26T00:00:00Z',
      finished_at: '2026-12-26T00:01:30Z',
      retry_after_ms: 600000,
      reset_at: '2026-12-26T00:11:30Z',
    }), 'utf8');
    const snap = buildMonitorSnapshot({ cwd: dir, taskId: 'MON-REG' });
    const a1 = snap.task.swarm.agents[0];
    assert.equal(a1.heartbeat_at, '2026-12-26T00:00:10Z');
    assert.equal(a1.grace_extended, true);
    assert.equal(a1.elapsed_sec, 90);
    assert.equal(a1.retry_after_ms, 600000);
    assert.equal(a1.reset_at, '2026-12-26T00:11:30Z');
  } finally {
    cleanup(dir);
  }
});

await test('R9: worktree .venv junction, safe cleanup, PYTHONPATH/DUO_MAIN_REPO env, and plan-check relative path warning', async () => {
  const dir = makeDir('duo-reg-venv-');
  try {
    const baseCommit = initGit(dir);
    const venvDir = path.join(dir, '.venv');
    fs.mkdirSync(venvDir, { recursive: true });
    fs.writeFileSync(path.join(venvDir, 'sentinel.txt'), 'keep-me', 'utf8');
    fs.writeFileSync(path.join(dir, '.gitignore'), '.venv/\n.duo-loop/\n', 'utf8');
    spawnSync('git', ['add', '.gitignore'], { cwd: dir, windowsHide: true });
    spawnSync('git', ['commit', '-m', 'add gitignore'], { cwd: dir, windowsHide: true });
    const headSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout.trim();
    assert.ok(headSha && headSha !== baseCommit);

    const taskId = 'VENV-1';
    const taskDir = path.join(dir, '.duo-loop', taskId);
    const wt = ensureAgentWorktree(dir, taskDir, taskId, 'agent-01', headSha, { clean: true, linkDeps: true });
    assert.equal(wt.ok, true, wt.error);
    assert.ok(wt.linkedDirs.includes('.venv'), `expected .venv in linkedDirs: ${JSON.stringify(wt.linkedDirs)}`);
    assert.equal(fs.lstatSync(path.join(wt.worktreeDir, '.venv')).isSymbolicLink(), true);

    // auditWorktreeChanges must ignore linked untracked .venv
    const audit = auditWorktreeChanges(wt.worktreeDir, headSha, ['src/a.js'], []);
    assert.deepEqual(audit.ownership_violations, []);
    assert.deepEqual(audit.frozen_violations, []);

    // Write valid edit in agent-01 and verify integration gate sees .venv junction + DUO_MAIN_REPO + worktree src in PYTHONPATH
    fs.writeFileSync(path.join(wt.worktreeDir, 'src', 'a.js'), 'export const a = 2;\n', 'utf8');
    const intRes = await runIntegrationGate({
      repoCwd: dir,
      taskDir,
      taskId,
      baseCommit: headSha,
      ownership: { mode: 'single', 'agent-01': { editable_files: ['src/a.js'] } },
      agentStates: { 'agent-01': { status: 'READY', base_commit: headSha, worktree_dir: wt.worktreeDir } },
      frozenFiles: [],
      integrationCmd: 'node -e "const fs=require(\'fs\'),path=require(\'path\');if(!fs.existsSync(\'.venv/sentinel.txt\'))process.exit(11);if(!process.env.DUO_MAIN_REPO)process.exit(12);const pp=(process.env.PYTHONPATH||\'\').split(path.delimiter)[0];if(!pp||!pp.toLowerCase().endsWith(path.sep+\'src\'))process.exit(13);"',
      linkDeps: true,
    });
    assert.equal(intRes.ok, true, JSON.stringify(intRes.result));

    // removeWorktree must unlink .venv junction without harming source .venv/sentinel.txt
    const rm = removeWorktree(dir, wt.worktreeDir, wt.branchName, { deleteBranch: true, taskDir });
    assert.equal(rm.ok, true, rm.error);
    assert.equal(fs.readFileSync(path.join(venvDir, 'sentinel.txt'), 'utf8'), 'keep-me');

    // evaluatePlanQuality warns on relative .duo-loop/... in handoff.md without blocking
    fs.mkdirSync(path.join(taskDir, 'agent-01'), { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'spec.md'), [
      '# Spec: VENV-1',
      '## Objective', 'Test relative path warning with full substantive objective details.',
      '## Architecture & Data Flow', 'Single lane updates src/a.js cleanly with zero cross-lane coupling.',
      '## Skeletal Foundation Blueprint', 'Existing src/a.js stub is ready for Phase 2 lane implementation.',
      '## Scope Control', 'Frozen Files: none',
      '## Risks & Edge Cases', 'Worktree isolation ensures safe validation on Windows and POSIX.',
      '## Acceptance Criteria', '- AC-1: src/a.js exports a = 2.',
      '## Verification Commands', '- `node --check src/a.js`',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(taskDir, 'interfaces.md'), '# Shared Interfaces\n`src/a.js` exports numeric constant `a` used by downstream callers.\n', 'utf8');
    fs.writeFileSync(path.join(taskDir, 'ownership.json'), JSON.stringify({
      mode: 'single',
      'agent-01': { primary_model: PRIMARY, editable_files: ['src/a.js'] },
    }), 'utf8');
    const templatesPath = path.resolve(path.dirname(RUNNER), '..', 'references', 'templates.md');
    const templatesText = fs.readFileSync(templatesPath, 'utf8');
    const walkTestLine = templatesText.split(/\r?\n/).find((l) => l.includes('`self_test_cmd` is concrete'));
    assert.ok(walkTestLine, 'Expected Walk Test self_test_cmd line in templates.md');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), `# Handoff\nRead .duo-loop/VENV-1/interfaces.md and edit \`src/a.js\` carefully.\n${walkTestLine}\n`, 'utf8');
    const pchk = evaluatePlanQuality(dir, taskId, {});
    assert.equal(pchk.ok, true, JSON.stringify(pchk.errors));
    assert.ok(pchk.warnings.some((w) => w.includes('relative .duo-loop')), `expected relative .duo-loop warning, got: ${JSON.stringify(pchk.warnings)}`);
  } finally {
    cleanup(dir);
  }
});

await test('R10: failover_controller JSONL-safe redactSecrets, space-separated error regexes, and quoted retry-after FREE_QUOTA', () => {
  // A1: Real production JSONL pattern (_PROMPT_TAG_TOKEN_RE = re.compile(r"...")) + escaped quotes + trailing backslash + truncated PEM
  const jsonlEvent = JSON.stringify({
    type: 'tool_use',
    part: {
      output: '_PROMPT_TAG_TOKEN_RE = re.compile(r"^\\[prompt\\](?=\\s|$)", re.IGNORECASE)\nAPI_KEY=abcd\\\n{"api_key":"sec\\"ret123"}\n-----BEGIN PRIVATE KEY-----\nMIIE_TRUNCATED',
    },
  });
  const redacted = redactSecrets(jsonlEvent);
  assert.doesNotThrow(() => JSON.parse(redacted), `redactSecrets corrupted JSONL: ${redacted}`);
  assert.ok(!redacted.includes('MIIE_TRUNCATED'));

  // A2: Space-separated provider messages without HTTP status codes
  const ctxCls = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'Error: context length exceeded for request', parsedErrors: [] });
  assert.equal(ctxCls.category, 'CONTEXT_OVERFLOW');
  const modCls = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'Provider error: model not found in catalog', parsedErrors: [] });
  assert.equal(modCls.category, 'MODEL_UNAVAILABLE');
  const authCls = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'invalid api key provided', parsedErrors: [] });
  assert.equal(authCls.category, 'AUTH_ERROR');
  const authFailCls = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'authentication failed for endpoint', parsedErrors: [] });
  assert.equal(authFailCls.category, 'AUTH_ERROR');

  // A8: Quoted JSON retry-after & SHARED_FREE_QUOTA_RE without 429
  assert.equal(extractRawRetryAfterMs('{"responseHeaders":{"retry-after":"3600"}}'), 3_600_000);
  const fqCls = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'Free usage limit reached. Retry after 2 hours', parsedErrors: [] });
  assert.equal(fqCls.category, 'FREE_QUOTA_EXHAUSTED');
  assert.equal(fqCls.freeQuotaExhausted, true);
  assert.equal(fqCls.maxRetries, 0);
});

await test('R11: integration_gate inHunk patch safety (SQL/MD --- lines) & last-applied receipt survives failed Iter 2', async () => {
  const dir = makeDir('duo-reg-int-');
  try {
    const baseCommit = initGit(dir);
    fs.writeFileSync(path.join(dir, 'src', 'query.sql'), '-- Note: old index\nSELECT 1;\n', 'utf8');
    spawnSync('git', ['add', 'src/query.sql'], { cwd: dir, windowsHide: true });
    spawnSync('git', ['commit', '-m', 'add sql'], { cwd: dir, windowsHide: true });
    const headSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout.trim();

    const taskId = 'INT-R11';
    const taskDir = path.join(dir, '.duo-loop', taskId);
    const wt = ensureAgentWorktree(dir, taskDir, taskId, 'agent-01', headSha, { clean: true });
    assert.equal(wt.ok, true, wt.error);

    // A4: Deleting `-- Note: old index` produces `--- Note: old index` inside hunk body; must NOT trigger OWNERSHIP_VIOLATION
    fs.writeFileSync(path.join(wt.worktreeDir, 'src', 'query.sql'), 'SELECT 2;\n', 'utf8');
    const r1 = await runIntegrationGate({
      repoCwd: dir,
      taskDir,
      taskId,
      baseCommit: headSha,
      ownership: { mode: 'single', 'agent-01': { editable_files: ['src/query.sql'] } },
      agentStates: { 'agent-01': { status: 'READY', base_commit: headSha, worktree_dir: wt.worktreeDir } },
      frozenFiles: [],
      integrationCmd: 'node -e "process.exit(0)"',
    });
    assert.equal(r1.ok, true, JSON.stringify(r1.result));
    assert.equal(fs.existsSync(path.join(taskDir, 'integration', 'last-applied.json')), true);

    // A3: Iter 2 fails integration test (overwrites result.json with passed: false) while Iter 1 remains applied on disk
    fs.writeFileSync(path.join(wt.worktreeDir, 'src', 'query.sql'), 'SELECT 3;\n', 'utf8');
    const r2 = await runIntegrationGate({
      repoCwd: dir,
      taskDir,
      taskId,
      baseCommit: headSha,
      ownership: { mode: 'single', 'agent-01': { editable_files: ['src/query.sql'] } },
      agentStates: { 'agent-01': { status: 'READY', base_commit: headSha, worktree_dir: wt.worktreeDir } },
      frozenFiles: [],
      integrationCmd: 'node -e "process.exit(1)"',
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.result.status, 'INTEGRATION_TEST_FAILED');

    // Iter 3 passes integration test -> must auto-clean Iter 1 via last-applied.json without INTEGRATION_CONFLICT (exit 6)
    fs.writeFileSync(path.join(wt.worktreeDir, 'src', 'query.sql'), 'SELECT 4;\n', 'utf8');
    const r3 = await runIntegrationGate({
      repoCwd: dir,
      taskDir,
      taskId,
      baseCommit: headSha,
      ownership: { mode: 'single', 'agent-01': { editable_files: ['src/query.sql'] } },
      agentStates: { 'agent-01': { status: 'READY', base_commit: headSha, worktree_dir: wt.worktreeDir } },
      frozenFiles: [],
      integrationCmd: 'node -e "process.exit(0)"',
    });
    assert.equal(r3.ok, true, JSON.stringify(r3.result));
    assert.equal(r3.result.auto_cleaned_prior_integration, true);
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'query.sql'), 'utf8').replace(/\r\n/g, '\n'), 'SELECT 4;\n');
    removeWorktree(dir, wt.worktreeDir, wt.branchName, { deleteBranch: true, taskDir });
  } finally {
    cleanup(dir);
  }
});

await test('R12: audit_validator prose titles, fallback_queue COOLDOWN_TEMP recovery & QUEUE_EXHAUSTED, buildCmdShimLine spaces', async () => {
  // A9: Normal English prose in heading must NOT be misparsed as CLOSED/VERIFIED/LOW
  const parsed = parseFindingsMarkdownWithMeta([
    '### F-01: Unhandled error when socket is closed',
    '- Severity: CRITICAL',
    '- Location: `src/a.js:1`',
    '- Evidence: `socket closed` threw unhandled error',
    '',
    '### F-02: JWT signature not verified on duplicate keys',
    '- Severity: MAJOR',
    '- Location: `src/a.js:1`',
    '- Evidence: invalid signature accepted with exit 0',
    '',
    '### F-03 [MAJOR] (CLOSED): Explicit delimited tag still works',
    '- Location: `src/a.js:1`',
    '- Evidence: verified fixed by unit test',
  ].join('\n'));
  assert.equal(parsed.findings.get('F-01').status, '', 'socket is closed must NOT set status=CLOSED');
  assert.equal(parsed.findings.get('F-01').severity, 'CRITICAL');
  assert.equal(parsed.findings.get('F-02').status, '', 'not verified / duplicate must NOT set closed status');
  assert.equal(parsed.findings.get('F-03').severity, 'MAJOR');
  assert.equal(parsed.findings.get('F-03').status, 'CLOSED');

  // B4: fallback_queue COOLDOWN_TEMP recovery after agent reset & forceHardReset + QUEUE_EXHAUSTED peer release
  const dir = makeDir('duo-reg-fq-');
  try {
    const taskDir = path.join(dir, '.duo-loop', 'FQ-R12');
    const regInit = initModelRegistry(taskDir, {
      primaries: { 'agent-01': PRIMARY, 'agent-02': SECONDARY },
      availableModelsList: [PRIMARY, SECONDARY, 'opencode/big-pickle', 'opencode/mimo-v2.6-flash-free'],
    });
    assert.equal(regInit.ok, true);
    const rsv1 = await reserveNextFallbackModel(taskDir, 'agent-01', { failedModel: PRIMARY, failureCategory: 'SERVER_ERROR', failureReason: '503' });
    assert.equal(rsv1.ok, true);
    assert.equal(rsv1.model, 'opencode/big-pickle');
    // Shared free quota cools all free models while agent-01 still references big-pickle
    await markSharedFreeModelsCooldown(taskDir, { failedModel: 'opencode/big-pickle', rawRetryAfterMs: 120_000, reason: 'quota' });
    // forceHardReset must reset agent-01 to primary AND return big-pickle to AVAILABLE + clear primary cooldown
    const afterForce = await resetModelsForNewIteration(taskDir, ['agent-01', 'agent-02'], null, { forceHardReset: true });
    const bp = afterForce.queue.find((q) => q.id === 'opencode/big-pickle');
    assert.equal(afterForce.agents['agent-01'].active_model, PRIMARY);
    assert.equal(bp.status, 'AVAILABLE', 'Released fallback model must recover from COOLDOWN_TEMP');
    assert.equal(afterForce.cooldowns[PRIMARY], undefined, 'forceHardReset must clear primary cooldown');

    // Peer in QUEUE_EXHAUSTED must not block agent-02 from reserving an AVAILABLE model
    const reg2 = readModelRegistry(taskDir);
    reg2.agents['agent-01'].status = 'QUEUE_EXHAUSTED';
    reg2.agents['agent-01'].active_model = 'opencode/big-pickle';
    fs.writeFileSync(path.join(taskDir, 'runner', 'model-registry.json'), JSON.stringify(reg2, null, 2), 'utf8');
    const rsv2 = await reserveNextFallbackModel(taskDir, 'agent-02', { failedModel: SECONDARY, failureCategory: 'SERVER_ERROR', failureReason: '503' });
    assert.equal(rsv2.ok, true);
    assert.equal(rsv2.model, 'opencode/big-pickle');
  } finally {
    cleanup(dir);
  }

  // B1: buildCmdShimLine executes Windows paths with spaces cleanly
  if (IS_WIN) {
    const spaceDir = makeDir('duo space dir ');
    try {
      const cmdPath = path.join(spaceDir, 'hello world.cmd');
      fs.writeFileSync(cmdPath, '@echo off\r\necho SHIM_SPACE_OK %~1\r\n', 'utf8');
      const cmdLine = buildCmdShimLine(cmdPath, ['arg1']);
      const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        windowsHide: true,
      });
      assert.equal(r.status, 0, `buildCmdShimLine failed on space path: ${r.stderr}`);
      assert.ok(r.stdout.includes('SHIM_SPACE_OK arg1'), r.stdout);
    } finally {
      cleanup(spaceDir);
    }
  }
});

await test('R13: init --overwrite cleans worktrees, --resume enforces max_swarm_runs, Batch-2 timeout delta & self-test preserved edits & gpgsign', async () => {
  const dir = makeDir('duo-reg-r13-');
  try {
    const baseCommit = initGit(dir);
    fs.writeFileSync(path.join(dir, 'src', 'b.js'), 'export const b = 1;\n', 'utf8');
    spawnSync('git', ['add', 'src/b.js'], { cwd: dir, windowsHide: true });
    spawnSync('git', ['commit', '-m', 'add b'], { cwd: dir, windowsHide: true });
    // Enable commit.gpgsign=true locally with bogus gpg program to prove commitBatchCheckpoint passes -c commit.gpgsign=false
    spawnSync('git', ['config', 'commit.gpgsign', 'true'], { cwd: dir, windowsHide: true });
    spawnSync('git', ['config', 'gpg.program', 'nonexistent-gpg-binary-xyz'], { cwd: dir, windowsHide: true });
    const headSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout.trim();

    // Create mock OpenCode CLI
    const mockScript = path.join(dir, 'mock_r13.mjs');
    fs.writeFileSync(mockScript, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('opencode mock 2.0'); process.exit(0); }
if (args[0] === 'models') { console.log('${PRIMARY}'); console.log('${SECONDARY}'); console.log('opencode/big-pickle'); console.log('opencode/mimo-v2.6-flash-free'); process.exit(0); }
const scFile = process.env.MOCK_SC_FILE;
const callsFile = process.env.MOCK_CALLS_FILE;
const calls = fs.existsSync(callsFile) ? JSON.parse(fs.readFileSync(callsFile, 'utf8')) : [];
const idx = calls.length;
calls.push({
  idx,
  args,
  env: {
    DUO_MAIN_REPO: process.env.DUO_MAIN_REPO || '',
    DUO_WORKTREE_DIR: process.env.DUO_WORKTREE_DIR || '',
    PYTHONPATH: process.env.PYTHONPATH || '',
  },
});
fs.writeFileSync(callsFile, JSON.stringify(calls), 'utf8');
const steps = JSON.parse(fs.readFileSync(scFile, 'utf8'));
const st = steps[Math.min(idx, steps.length - 1)];
if (st.editFile) {
  const full = path.join(process.cwd(), st.editFile);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, st.editContent, 'utf8');
}
if (st.stdout) process.stdout.write(st.stdout);
if (st.stderr) process.stderr.write(st.stderr);
if (st.sleepMs) setTimeout(() => process.exit(st.exitCode ?? 0), st.sleepMs);
else process.exit(st.exitCode ?? 0);
`, 'utf8');
    const mockBin = IS_WIN ? path.join(dir, 'mock_r13.cmd') : path.join(dir, 'mock_r13.sh');
    if (IS_WIN) fs.writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
    else { fs.writeFileSync(mockBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8'); fs.chmodSync(mockBin, 0o755); }

    const taskId = 'R13-TASK';
    const taskDir = path.join(dir, '.duo-loop', taskId);
    fs.mkdirSync(path.join(taskDir, 'agent-01'), { recursive: true });
    const ownPath = path.join(taskDir, 'ownership.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      mode: 'single',
      'agent-01': {
        primary_model: PRIMARY,
        editable_files: ['src/a.js', 'src/b.js'],
        self_test_cmd: 'node -e "const fs=require(\'fs\');if(!fs.readFileSync(\'src/b.js\',\'utf8\').includes(\'FIXED\'))process.exit(1)"',
        batches: [
          { id: 'batch-01', editable_files: ['src/a.js'] },
          { id: 'batch-02', editable_files: ['src/b.js'] },
        ],
      },
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff\nEdit src/a.js then src/b.js.\n', 'utf8');
    const scFile = path.join(dir, 'sc.json');
    const callsFile = path.join(dir, 'calls.json');
    const env = { ...process.env, OPENCODE_BIN: mockBin, MOCK_SC_FILE: scFile, MOCK_CALLS_FILE: callsFile, DUO_SKIP_OLLAMA_UNLOAD: '1' };

    const init1 = spawnSync(process.execPath, [RUNNER, 'init', '--cwd', dir, '--task', taskId, '--ownership', ownPath, '--max-swarm-runs', '2'], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(init1.status, 0, init1.stdout + init1.stderr);

    // Scenario:
    // 0: Batch 1 edits src/a.js -> checkpoint commits cleanly despite commit.gpgsign=true!
    // 1: Batch 2 times out with ZERO edits -> must NOT smart-preserve Batch 1's edits; resets & switches to big-pickle
    // 2: Fallback on Batch 2 exits 0 with prose only (0 edits) -> must trigger INCOMPLETE_NO_CHANGES (repair 1) instead of false DONE!
    // 3: Repair 1 edits src/b.js (without FIXED) -> Batch 2 passes syntax, then Lane Self-Test fails!
    // 4: Self-test repair edits src/b.js with FIXED, then times out -> Smart Timeout Preservation keeps valid delta!
    // 5: Self-test repair fallback verifies preserved edit and exits 0 with 0 extra edits -> must pass (no false INCOMPLETE_NO_CHANGES)!
    fs.writeFileSync(scFile, JSON.stringify([
      { exitCode: 0, editFile: 'src/a.js', editContent: 'export const a = 2;\n', stdout: JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'b1' } }) + '\n' },
      { exitCode: 0, sleepMs: 2500, stdout: JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'hang' } }) + '\n' },
      { exitCode: 0, stdout: JSON.stringify({ type: 'text', sessionID: 's2', part: { text: 'prose only' } }) + '\n' },
      { exitCode: 0, editFile: 'src/b.js', editContent: 'export const b = 2;\n', stdout: JSON.stringify({ type: 'text', sessionID: 's2', part: { text: 'b2 edit' } }) + '\n' },
      { exitCode: 0, sleepMs: 2500, editFile: 'src/b.js', editContent: 'export const b = "FIXED";\n', stdout: JSON.stringify({ type: 'text', sessionID: 's2', part: { text: 'fixing' } }) + '\n' },
      { exitCode: 0, stdout: JSON.stringify({ type: 'text', sessionID: 's3', part: { text: 'verified preserved fix' } }) + '\n' },
    ]), 'utf8');
    fs.writeFileSync(callsFile, '[]', 'utf8');

    const runRes = spawnSync(process.execPath, [RUNNER, 'run', '--cwd', dir, '--task', taskId, '--timeout-sec', '1', '--stall-timeout-sec', '0', '--retry-delay-ms', '10', '--skip-ollama'], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(runRes.status, 0, runRes.stdout + runRes.stderr);
    const calls = JSON.parse(fs.readFileSync(callsFile, 'utf8'));
    assert.equal(calls.length, 6, `Expected 6 calls (proving Batch-2 prose-only was caught AND self-test preserved edit passed), got ${calls.length}`);
    const expectedWtDir = path.join(taskDir, 'worktrees', 'agent-01');
    const expectedSrc = path.join(path.resolve(expectedWtDir), 'src');
    for (const c of calls) {
      assert.equal(c.env.DUO_MAIN_REPO, path.resolve(dir), `call ${c.idx} missing DUO_MAIN_REPO`);
      assert.equal(c.env.DUO_WORKTREE_DIR, path.resolve(expectedWtDir), `call ${c.idx} missing DUO_WORKTREE_DIR`);
      const firstPp = (c.env.PYTHONPATH || '').split(path.delimiter)[0] || '';
      const ppMatch = IS_WIN ? firstPp.toLowerCase() === expectedSrc.toLowerCase() : firstPp === expectedSrc;
      assert.equal(ppMatch, true, `call ${c.idx} expected PYTHONPATH[0]=${expectedSrc}, got ${firstPp}`);
    }
    assert.ok(fs.readFileSync(path.join(dir, 'src', 'b.js'), 'utf8').includes('FIXED'));

    // B2: --resume must block when resume_runs >= max_swarm_runs even when swarm_runs < max_swarm_runs
    const stPath = path.join(taskDir, 'state.json');
    const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
    st.swarm_runs = 1;
    st.resume_runs = 2; // == max_swarm_runs (2)
    st.status = 'TIMEOUT';
    fs.writeFileSync(stPath, JSON.stringify(st, null, 2), 'utf8');
    const resumeBlocked = spawnSync(process.execPath, [RUNNER, 'run', '--cwd', dir, '--task', taskId, '--resume', '--skip-ollama'], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(resumeBlocked.status, 2, resumeBlocked.stdout);
    assert.equal(JSON.parse(resumeBlocked.stdout).status, 'MAX_SWARM_RUNS_REACHED');

    // A5: init --overwrite must remove existing worktree & branch so stale commits never leak
    const wtDir = path.join(taskDir, 'worktrees', 'agent-01');
    assert.equal(fs.existsSync(wtDir), true, 'worktree should exist before overwrite');
    const initOver = spawnSync(process.execPath, [RUNNER, 'init', '--cwd', dir, '--task', taskId, '--ownership', ownPath, '--overwrite'], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(initOver.status, 0, initOver.stdout + initOver.stderr);
    assert.equal(fs.existsSync(wtDir), false, 'init --overwrite must remove stale worktree');
    const brList = spawnSync('git', ['branch', '--list', `duo/${taskId}/agent-01`], { cwd: dir, encoding: 'utf8', windowsHide: true });
    assert.equal(brList.stdout.trim(), '', 'init --overwrite must delete stale lane branch');
  } finally {
    cleanup(dir);
  }
});

await test('R14: Smart Timeout Preservation keeps prior uncommitted edits on 0-delta stall & skips no-op resets', async () => {
  const dir = makeDir('duo-reg-r14-');
  try {
    initGit(dir);
    const mockScript = path.join(dir, 'mock_r14.mjs');
    fs.writeFileSync(mockScript, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('opencode mock 2.0'); process.exit(0); }
if (args[0] === 'models') { console.log('${PRIMARY}'); console.log('${SECONDARY}'); console.log('opencode/big-pickle'); console.log('opencode/mimo-v2.6-flash-free'); console.log('opencode/hy4-flash-free'); process.exit(0); }
const scFile = process.env.MOCK_SC_FILE;
const callsFile = process.env.MOCK_CALLS_FILE;
const calls = fs.existsSync(callsFile) ? JSON.parse(fs.readFileSync(callsFile, 'utf8')) : [];
const idx = calls.length;
calls.push({ idx });
fs.writeFileSync(callsFile, JSON.stringify(calls), 'utf8');
const steps = JSON.parse(fs.readFileSync(scFile, 'utf8'));
const st = steps[Math.min(idx, steps.length - 1)];
if (st.editFile) {
  const full = path.join(process.cwd(), st.editFile);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, st.editContent, 'utf8');
}
if (st.stdout) process.stdout.write(st.stdout);
if (st.sleepMs) setTimeout(() => process.exit(st.exitCode ?? 0), st.sleepMs);
else process.exit(st.exitCode ?? 0);
`, 'utf8');
    const mockBin = IS_WIN ? path.join(dir, 'mock_r14.cmd') : path.join(dir, 'mock_r14.sh');
    if (IS_WIN) fs.writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
    else { fs.writeFileSync(mockBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8'); fs.chmodSync(mockBin, 0o755); }

    const taskId = 'R14-PRESERVE';
    const taskDir = path.join(dir, '.duo-loop', taskId);
    fs.mkdirSync(path.join(taskDir, 'agent-01'), { recursive: true });
    const ownPath = path.join(taskDir, 'ownership.json');
    fs.writeFileSync(ownPath, JSON.stringify({
      mode: 'single',
      'agent-01': { primary_model: PRIMARY, editable_files: ['src/a.js'] },
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff\nEdit src/a.js.\n', 'utf8');
    const scFile = path.join(dir, 'sc.json');
    const callsFile = path.join(dir, 'calls.json');
    const env = { ...process.env, OPENCODE_BIN: mockBin, MOCK_SC_FILE: scFile, MOCK_CALLS_FILE: callsFile, DUO_SKIP_OLLAMA_UNLOAD: '1' };

    // Case A: #1 clean stall (no-op, must NOT increment rst) -> #2 writes valid edit & stalls (preserved) -> #3 0-delta stall (MUST keep #2's valid edit!) -> #4 verifies
    fs.writeFileSync(scFile, JSON.stringify([
      { exitCode: 0, sleepMs: 3000, stdout: JSON.stringify({ type: 'step_start' }) + '\n' },
      { exitCode: 0, sleepMs: 3000, editFile: 'src/a.js', editContent: 'export const a = 141;\n', stdout: JSON.stringify({ type: 'step_start' }) + '\n' },
      { exitCode: 0, sleepMs: 3000, stdout: JSON.stringify({ type: 'step_start' }) + '\n' },
      { exitCode: 0, stdout: JSON.stringify({ type: 'text', sessionID: 's14', part: { text: 'verified preserved' } }) + '\n' },
    ]), 'utf8');
    fs.writeFileSync(callsFile, '[]', 'utf8');

    const initR = spawnSync(process.execPath, [RUNNER, 'init', '--cwd', dir, '--task', taskId, '--ownership', ownPath], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(initR.status, 0, initR.stdout + initR.stderr);
    const runR = spawnSync(process.execPath, [RUNNER, 'run', '--cwd', dir, '--task', taskId, '--timeout-sec', '5', '--stall-timeout-sec', '1', '--retry-delay-ms', '10', '--skip-ollama'], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(runR.status, 0, runR.stdout + runR.stderr);
    const runJson = JSON.parse(runR.stdout);
    assert.equal(runJson.agents['agent-01'].checkpoint_resets, 0, 'Clean 0-edit stall and 0-delta follow-up stall must NOT increment checkpoint_resets');
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.js'), 'utf8').trim(), 'export const a = 141;');
    const recMd = fs.readFileSync(path.join(taskDir, 'agent-01', 'iter-01', 'recovery.md'), 'utf8');
    assert.ok(recMd.includes('Smart Timeout Preserved:** `true`'), recMd);
  } finally {
    cleanup(dir);
  }
});

await test('R15: spawnBinaryAsync extends stallTimer 1x for background_wait & unfinished shell tool while keeping step_start strict', async () => {
  const dir = makeDir('duo-reg-r15-');
  try {
    initGit(dir);
    const mockScript = path.join(dir, 'mock_r15.mjs');
    fs.writeFileSync(mockScript, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('opencode mock 2.0'); process.exit(0); }
if (args[0] === 'models') { console.log('${PRIMARY}'); console.log('${SECONDARY}'); process.exit(0); }
const mode = process.env.MOCK_R15_MODE;
if (mode === 'bg_ok') {
  // Split JSONL line across two stdout chunks to verify line buffering!
  process.stdout.write('{"type":"backgr');
  setTimeout(() => {
    process.stdout.write('ound_wait","jobs":[{"id":"j1"}]}\\n');
    setTimeout(() => {
      fs.writeFileSync(path.join(process.cwd(), 'src', 'a.js'), 'export const a = 151;\\n', 'utf8');
      process.stdout.write(JSON.stringify({ type: 'text', sessionID: 's15', part: { text: 'bg done' } }) + '\\n');
      process.exit(0);
    }, 1450);
  }, 50);
} else if (mode === 'shell_hang') {
  process.stdout.write(JSON.stringify({ type: 'tool_use', part: { tool: 'bash', callID: 'c1', state: { status: 'running' } } }) + '\\n');
  setTimeout(() => process.exit(0), 6000);
} else {
  process.stdout.write(JSON.stringify({ type: 'step_start' }) + '\\n');
  setTimeout(() => process.exit(0), 6000);
}
`, 'utf8');
    const mockBin = IS_WIN ? path.join(dir, 'mock_r15.cmd') : path.join(dir, 'mock_r15.sh');
    if (IS_WIN) fs.writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
    else { fs.writeFileSync(mockBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8'); fs.chmodSync(mockBin, 0o755); }

    const runCase = (taskId, mode) => {
      const taskDir = path.join(dir, '.duo-loop', taskId);
      fs.mkdirSync(path.join(taskDir, 'agent-01'), { recursive: true });
      const ownPath = path.join(taskDir, 'ownership.json');
      fs.writeFileSync(ownPath, JSON.stringify({
        mode: 'single',
        'agent-01': { primary_model: PRIMARY, editable_files: ['src/a.js'] },
      }, null, 2), 'utf8');
      fs.writeFileSync(path.join(taskDir, 'agent-01', 'handoff.md'), '# Handoff\nEdit src/a.js.\n', 'utf8');
      const env = { ...process.env, OPENCODE_BIN: mockBin, MOCK_R15_MODE: mode, DUO_SKIP_OLLAMA_UNLOAD: '1' };
      const initR = spawnSync(process.execPath, [RUNNER, 'init', '--cwd', dir, '--task', taskId, '--ownership', ownPath], { env, encoding: 'utf8', windowsHide: true });
      assert.equal(initR.status, 0, initR.stdout + initR.stderr);
      const t0 = Date.now();
      const res = spawnSync(process.execPath, [RUNNER, 'run', '--cwd', dir, '--task', taskId, '--timeout-sec', '5', '--stall-timeout-sec', '1', '--no-fallback', '--skip-ollama'], { env, encoding: 'utf8', windowsHide: true });
      return { res, elapsedMs: Date.now() - t0 };
    };

    // Case A: background_wait (split across chunks) gets 1x extension from 1s -> 2s, finishes at ~1.5s!
    const cA = runCase('R15-BG', 'bg_ok');
    assert.equal(cA.res.status, 0, cA.res.stdout + cA.res.stderr);
    const jA = JSON.parse(cA.res.stdout);
    assert.equal(jA.agents['agent-01'].stall_grace_extended, true, 'background_wait should have recorded stall_grace_extended');
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.js'), 'utf8').trim(), 'export const a = 151;');

    // Reset main repo file before Case B
    spawnSync('git', ['checkout', '--', 'src/a.js'], { cwd: dir, windowsHide: true });

    // Case B: unfinished shell tool gets 1x bounded extension (~2s), NOT full 5s wall timeout
    const cB = runCase('R15-SHELL', 'shell_hang');
    assert.equal(cB.res.status, 43, cB.res.stdout);
    const jB = JSON.parse(cB.res.stdout);
    const aB = jB.agents['agent-01'];
    const durB = Date.parse(aB.finished_at) - Date.parse(aB.started_at);
    assert.equal(aB.last_category, 'STALL_TIMEOUT');
    assert.equal(aB.failover_count, 0);
    assert.equal(aB.stall_grace_extended, true);
    assert.ok(durB >= 1800 && durB < 4600, `Expected bounded ~2s shell stall timeout, got ${durB}ms`);

    // Case C: step_start stays strict at ~1s (no extension)
    const cC = runCase('R15-STEP', 'step_hang');
    assert.equal(cC.res.status, 43, cC.res.stdout);
    const jC = JSON.parse(cC.res.stdout);
    const aC = jC.agents['agent-01'];
    const durC = Date.parse(aC.finished_at) - Date.parse(aC.started_at);
    assert.equal(aC.last_category, 'STALL_TIMEOUT');
    assert.equal(aC.failover_count, 0);
    assert.ok(!aC.stall_grace_extended, 'step_start must NOT receive stall_grace_extended');
    assert.ok(durB > durC + 500, `Expected shell_hang (${durB}ms) to outlive step_hang (${durC}ms) by >500ms`);
  } finally {
    cleanup(dir);
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\ntest_audit_regressions summary: ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length === 0 ? 0 : 1);
