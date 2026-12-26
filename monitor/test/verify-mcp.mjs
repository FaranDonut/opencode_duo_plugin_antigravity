#!/usr/bin/env node
/**
 * verify-mcp.mjs — End-to-end stdio JSON-RPC verification for opencode-duo_monitor (v3.5.0).
 * Verifies MCP App metadata, aux_pane-only entrypoint, app-only polling tool, HTML constraints,
 * security boundaries (SHA injection, file_uri confinement/symlink, task_id, cwd/roots, redaction),
 * swarm-path fidelity, single-lane mode, normalization, and strict read-only guarantee.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  derivePhase,
  parseEvalMarkdown,
  parseExecReportSummary,
  readBoundedTail,
  resolveConfinedFileUri,
} from '../lib/duo-reader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverScript = path.resolve(__dirname, '..', 'server.mjs');

class StdioMcpClient {
  constructor(args, { onRequest = null } = {}) {
    this.child = spawn(process.execPath, [serverScript, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.stdoutProtocolErrors = [];
    this.onRequest = onRequest;

    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          this.stdoutProtocolErrors.push(`Non-JSON stdout line: ${line.slice(0, 200)} (${err.message})`);
          continue;
        }
        if (msg.method && msg.id !== undefined && typeof this.onRequest === 'function') {
          Promise.resolve(this.onRequest(msg.method, msg.params || {}))
            .then((result) => {
              this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
            })
            .catch((err) => {
              this.child.stdin.write(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32603, message: err?.message || String(err) },
              }) + '\n');
            });
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`RPC error: ${JSON.stringify(msg.error)}`));
          else resolve(msg.result);
        }
      }
    });
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8');
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (stderr: ${this.stderr})`));
      }, 10000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.child.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  close() {
    try {
      this.child.stdin.end();
      this.child.kill();
    } catch {
      // ignore
    }
  }
}

function snapshotTreeState(rootDir) {
  const result = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        result[rel] = `symlink:${fs.readlinkSync(full)}`;
      } else if (entry.isDirectory()) {
        walk(full);
      } else {
        result[rel] = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
      }
    }
  };
  walk(rootDir);
  return result;
}

function createFixtureRepo() {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-monitor-repo-'));
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: tmpRepo, encoding: 'utf8', shell: false });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };

  git('init', '-b', 'feat/demo');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');

  fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'src', 'contract.ts'), 'export interface Widget { id: string; }\n');
  fs.writeFileSync(path.join(tmpRepo, 'src', 'widget.ts'), 'export const makeWidget = () => ({ id: "1" });\n');
  fs.writeFileSync(path.join(tmpRepo, '..env'), 'SAMPLE=ok\n');
  fs.writeFileSync(path.join(tmpRepo, '.gitignore'), '.duo-loop/\n');
  git('add', '.');
  git('commit', '-m', 'chore: foundation baseline');
  const baseCommit = git('rev-parse', 'HEAD');

  fs.writeFileSync(path.join(tmpRepo, 'src', 'widget.ts'), 'export const makeWidget = (id: string) => ({ id });\n');

  const taskDir = path.join(tmpRepo, '.duo-loop', 'DEMO-01');
  const iter1 = path.join(taskDir, 'iter-01');
  fs.mkdirSync(iter1, { recursive: true });

  fs.writeFileSync(
    path.join(taskDir, 'state.json'),
    JSON.stringify(
      {
        task_id: 'DEMO-01',
        cwd: tmpRepo,
        execution_mode: 'swarm',
        model: 'opencode/deepseek-v4.1-flash-free',
        fallback_model: 'opencode/mimo-v2.6-flash-free',
        active_model: 'opencode/mimo-v2.6-flash-free',
        max_rework: 3,
        max_replan: 3,
        max_swarm_runs: 7,
        max_audit_rounds: 2,
        audit_rounds: 1,
        audit_iteration: 1,
        audit_valid: true,
        strict_plan: true,
        plan_verified: true,
        awaiting_human_approval: false,
        final_decision_owner: 'USER',
        plan_approval: { approved: true, by: 'user', at: new Date().toISOString() },
        baseline_check: { cmd: 'npm test', passed: true, exit_code: 0, at: new Date().toISOString() },
        foundation_commit: baseCommit,
        foundation_tag: 'DEMO-01-foundation-v1',
        branch: 'feat/demo',
        iteration: 1,
        rework_count: 1,
        session_id: 'ses_demo_123',
        status: 'REWORK',
        frozen_files: ['src/contract.ts'],
        workload: {
          status: 'BALANCED',
          overridden: false,
          recommended_timeout_sec: 180,
          warnings: [],
          lanes: {
            'agent-01': { file_count: 1, existing_loc: 2, share_pct: 50 },
            'agent-02': { file_count: 1, existing_loc: 2, share_pct: 50 },
          },
        },
        open_findings: ['F-01'],
        previous_open_findings: [],
        failover: {
          state: 'RECOVERY_COMPLETE',
          primary_model: 'opencode/deepseek-v4.1-flash-free',
          fallback_model: 'opencode/mimo-v2.6-flash-free',
          active_model: 'opencode/mimo-v2.6-flash-free',
          primary_status: 'FAILED',
          fallback_status: 'ACTIVE',
          retry_count: 0,
          failover_count: 1,
          last_category: 'TIMEOUT',
          last_reason: 'DeepSeek TIMEOUT -> MiMo activated sk-failoversecret123456',
          last_switch_at: new Date().toISOString(),
          recovery_file: '.duo-loop/DEMO-01/agent-01/iter-01/recovery.md',
          git_checkpoint_available: true,
        },
        last_verify: {
          iteration: 1,
          cmd: 'npm test',
          exit_code: 1,
          timed_out: false,
          passed: false,
          frozen_violations: [],
          log_file: path.join(iter1, 'test.log'),
          at: new Date().toISOString(),
        },
        last_error: 'Bearer supersecretbearertoken99',
        history: [
          { iteration: 1, event: 'PLAN_APPROVED', by: 'user', budget_note: 'ok', at: new Date().toISOString() },
          { iteration: 1, event: 'SWARM_RUN', status: 'READY', agents: ['agent-01', 'agent-02'], at: new Date().toISOString() },
          { iteration: 1, event: 'SWARM_INTEGRATION', status: 'INTEGRATED', passed: true, integrated_files: ['src/widget.ts'], conflicts: [], at: new Date().toISOString() },
          { iteration: 1, event: 'VERIFY', cmd: 'npm test', exit_code: 1, passed: false, at: new Date().toISOString() },
          { iteration: 1, event: 'AUDIT_REJECTED', audit_rounds: 1, issues: ['Missing evidence'], at: new Date().toISOString() },
          { iteration: 1, event: 'EVAL_BLOCKED', decision: 'MAX_REWORK_REACHED', open_findings: ['F-01'], note: 'cap', at: new Date().toISOString() },
          { iteration: 1, event: 'EVAL', decision: 'REWORK', open_findings: ['F-01'], note: 'Validate empty ID', at: new Date().toISOString() },
        ],
        updated_at: new Date().toISOString(),
      },
      null,
      2
    )
  );

  fs.writeFileSync(
    path.join(taskDir, 'spec.md'),
    [
      '# Task Specification: DEMO-01',
      '',
      '## Objective',
      'Add empty ID validation on Widget factory.',
      '',
      '## Scope Control',
      '### Frozen Files',
      '- `src/contract.ts`',
      '',
      '### Editable Files',
      '- `src/widget.ts`',
      '',
      '## Acceptance Criteria',
      '- [x] **AC-1:** `makeWidget` accepts string `id`',
      '- [ ] **AC-2:** `makeWidget` rejects empty `id`',
      '',
      '## Verification Commands',
      '- `npm test`',
    ].join('\n')
  );

  // Use swarm-native paths ONLY (no root model-switch.log, handoff.md, or exec-report.jsonl)
  fs.writeFileSync(path.join(iter1, 'findings.md'), '# Audit Findings: DEMO-01\n- F-01 MAJOR OPEN\n');
  fs.writeFileSync(path.join(iter1, 'audit-report.md'), '# Audit Report: DEMO-01\nRead-only verification complete.\n');
  fs.writeFileSync(path.join(taskDir, 'baseline-check.log'), 'BASELINE PASS\n');
  fs.mkdirSync(path.join(taskDir, 'integration'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'integration', 'integration.log'), 'INTEGRATION PASS\n');
  fs.writeFileSync(path.join(taskDir, 'integration', 'result.json'), JSON.stringify({
    status: 'INTEGRATED',
    passed: true,
    iteration: 1,
    integration_branch: 'duo/DEMO-01/integration',
    integrated_files: ['src/widget.ts'],
    conflicts: [],
    rolled_back: false,
    integration_test: { ran: true, cmd: 'npm test', exit_code: 0, passed: true },
  }, null, 2));
  fs.mkdirSync(path.join(taskDir, 'runner'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'runner', 'peer-context-agent-01.md'), '# Peer context A1\n');
  fs.writeFileSync(path.join(taskDir, 'runner', 'model-registry.json'), JSON.stringify({
    queue: [
      { index: 1, label: 'Hy4 Flash', id: 'opencode/hy4-flash-free', available: true, status: 'AVAILABLE', owner: null },
      { index: 2, label: 'Big Pickle', id: 'opencode/big-pickle', available: false, status: 'COOLDOWN_TEMP', owner: null, last_reason: '429 rate limit' },
      { index: 3, label: 'Broken Model', id: 'opencode/broken', available: false, status: 'UNAVAILABLE_HARD', owner: null, last_reason: '404 model not found' },
      { index: 4, label: 'Bad Status', id: 'opencode/bad', available: false, status: 12345, owner: null },
    ],
  }, null, 2));
  fs.writeFileSync(path.join(taskDir, 'ownership.json'), JSON.stringify({
    mode: 'dual',
    'agent-01': { primary_model: 'opencode/deepseek-v4.1-flash-free', editable_files: ['src/widget.ts'] },
    'agent-02': { primary_model: 'opencode/mimo-v2.6-flash-free', editable_files: ['src/helper.ts'] },
  }, null, 2));
  fs.mkdirSync(path.join(taskDir, 'agent-01', 'iter-01'), { recursive: true });
  fs.mkdirSync(path.join(taskDir, 'agent-01', 'iter-02'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'agent-01', 'state.json'), JSON.stringify({
    agent_id: 'agent-01',
    status: 'READY',
    primary_model: 'opencode/deepseek-v4.1-flash-free',
    active_model: 'opencode/deepseek-v4.1-flash-free',
    editable_files: ['src/widget.ts'],
    changed_files: ['src/widget.ts'],
  }, null, 2));
  fs.writeFileSync(path.join(taskDir, 'agent-01', 'model-switch.log'), '[2026-12-23T09:00:00Z] lane=agent-01 RECOVERY_COMPLETE sk-switchsecret999999\n');
  fs.writeFileSync(path.join(taskDir, 'agent-01', 'iter-01', 'handoff.md'), '# A1 Handoff DEMO-01\nContinue widget validation.\n');
  fs.writeFileSync(path.join(taskDir, 'agent-01', 'iter-01', 'batch-progress.md'), '# Batch Progress A1\nBatch 1/2 DONE\n');
  fs.writeFileSync(path.join(taskDir, 'agent-01', 'iter-01', 'recovery.md'), '# A1 recovery\n');
  fs.writeFileSync(path.join(taskDir, 'agent-01', 'iter-01', 'exec-stderr.log'), 'api_key=stderrsecret123456\n');
  fs.writeFileSync(
    path.join(taskDir, 'agent-01', 'iter-01', 'exec-report.jsonl'),
    [
      JSON.stringify({ type: 'text', sessionID: 'ses_a1_123', part: { text: 'Updated widget.ts with Bearer tokensecret123456' } }),
      ...Array.from({ length: 12 }, (_, i) => JSON.stringify({ type: 'error', error: `err-${i} sk-errsecret123456` })),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(path.join(taskDir, 'agent-01', 'iter-02', 'batch-progress.md'), '# Iter 2 batch\n');

  fs.mkdirSync(path.join(taskDir, 'agent-02'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'agent-02', 'state.json'), JSON.stringify({
    agent_id: 'agent-02',
    status: 'READY',
    primary_model: 'opencode/mimo-v2.6-flash-free',
    active_model: 'opencode/mimo-v2.6-flash-free',
    editable_files: ['src/helper.ts'],
    changed_files: [],
  }, null, 2));

  fs.writeFileSync(path.join(iter1, 'test.log'), 'FAIL: empty id did not throw (sk-testlogsecret123456)\n');
  fs.writeFileSync(
    path.join(iter1, 'eval.md'),
    [
      '# Evaluation: DEMO-01 — Iteration 01',
      '',
      '- **Diff Basis:** `git diff ' + baseCommit + '`',
      '- **Verify Command & Exit Code:** `npm test` (`exit=1`)',
      '- **Test Log:** `iter-01/test.log`',
      '- **Reviewer:** `Subagent Gemini Helium (XHigh)`',
      '- **Decision Maker:** `Orchestrator Gemini Neon (High)`',
      '- **Decision:** `REWORK`',
      '',
      '## Acceptance Criteria Status',
      '| AC | Status | Bukti |',
      '| :--- | :--- | :--- |',
      '| AC-1 | PASS | src/widget.ts:1 accepts id |',
      '| AC-2 | FAIL | Does not throw on empty id |',
      '',
      '## Findings',
      '| ID | Severity | Status | Lokasi (`file:baris`) | Deskripsi | Bukti / Reproduksi |',
      '| :--- | :--- | :--- | :--- | :--- | :--- |',
      '| F-01 | MAJOR | OPEN | `src/widget.ts:1` | Missing empty string check | `makeWidget("")` api_key=evalsecret987654 |',
      '| F-02 | MINOR | OPEN | `../../etc/passwd:1` | Escape path test | Should produce null file_uri |',
      '| F-03 | MINOR | OPEN | `src/missing.ts:10` | Missing file test | file_exists should be false |',
    ].join('\n')
  );

  // Single-lane task fixture
  const singleDir = path.join(tmpRepo, '.duo-loop', 'SINGLE-01');
  fs.mkdirSync(path.join(singleDir, 'agent-01', 'iter-01'), { recursive: true });
  fs.writeFileSync(path.join(singleDir, 'state.json'), JSON.stringify({
    task_id: 'SINGLE-01',
    execution_mode: 'swarm',
    lane_mode: 'single',
    status: 'REPAIRING',
    iteration: 1,
    max_rework: 3,
    rework_count: 0,
    branch: 'feat/demo',
    foundation_commit: baseCommit,
    updated_at: '2026-01-01T00:00:00.000Z',
  }, null, 2));
  fs.writeFileSync(path.join(singleDir, 'ownership.json'), JSON.stringify({
    mode: 'single',
    'agent-01': { primary_model: 'opencode/deepseek-v4.1-flash-free', editable_files: ['src/widget.ts'] },
  }, null, 2));
  fs.writeFileSync(path.join(singleDir, 'agent-01', 'state.json'), JSON.stringify({
    agent_id: 'agent-01',
    status: 'REPAIRING',
    primary_model: 'opencode/deepseek-v4.1-flash-free',
    active_model: 'opencode/deepseek-v4.1-flash-free',
    editable_files: ['src/widget.ts'],
  }, null, 2));

  // Malicious foundation_commit task fixture (F-09)
  const injectDir = path.join(tmpRepo, '.duo-loop', 'INJECT-01');
  const injectedOut = path.join(tmpRepo, 'injected-output-must-not-exist.txt');
  fs.mkdirSync(injectDir, { recursive: true });
  fs.writeFileSync(path.join(injectDir, 'state.json'), JSON.stringify({
    task_id: 'INJECT-01',
    execution_mode: 'legacy',
    status: 'EXECUTED',
    iteration: 1,
    max_rework: 3,
    rework_count: 0,
    branch: 'feat/demo',
    foundation_commit: `--output=${injectedOut}`,
    updated_at: '2025-01-01T00:00:00.000Z',
  }, null, 2));

  // Broken integration result.json fixture (F-43)
  const brokenDir = path.join(tmpRepo, '.duo-loop', 'BROKEN-01');
  fs.mkdirSync(path.join(brokenDir, 'integration'), { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'state.json'), JSON.stringify({
    task_id: 'BROKEN-01',
    execution_mode: 'swarm',
    status: 'INTEGRATION_ERROR',
    iteration: 1,
    updated_at: '2024-01-01T00:00:00.000Z',
  }, null, 2));
  fs.writeFileSync(path.join(brokenDir, 'integration', 'result.json'), JSON.stringify({
    status: { bad: true },
    passed: false,
    error: 'boom sk-intsecret123456',
    rolled_back: true,
  }, null, 2));

  return { tmpRepo, baseCommit, injectedOut };
}

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-monitor-data-'));
const tmpOutside = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-monitor-outside-'));
const outsideSecret = path.join(tmpOutside, 'secret.txt');
fs.writeFileSync(outsideSecret, 'outside secret');

const { tmpRepo, injectedOut } = createFixtureRepo();
const client = new StdioMcpClient([`--data-dir=${tmpData}`]);
const rootsClient = new StdioMcpClient([`--data-dir=${tmpData}`], {
  onRequest: async (method) => {
    if (method === 'roots/list') {
      return { roots: [{ uri: pathToFileURL(tmpRepo).href, name: 'fixture' }] };
    }
    return {};
  },
});

try {
  // Unit checks: header-based 7-col findings.md, UTF-8 boundary tail, ..env, symlink/junction, derivePhase
  const eval7 = parseEvalMarkdown([
    '## Findings',
    '| ID | Severity | Status | Lane | Lokasi | Deskripsi | Bukti |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    '| F-09 | CRITICAL | OPEN | agent-01 | `src/widget.ts:1` | Bug \\| pipe | `foo` |',
  ].join('\n'));
  assert.equal(eval7.findings.length, 1);
  assert.equal(eval7.findings[0].lane, 'agent-01');
  assert.equal(eval7.findings[0].file_path, 'src/widget.ts');
  assert.equal(eval7.findings[0].line, 1);
  assert.equal(eval7.findings[0].description, 'Bug | pipe');

  const dotDotEnv = resolveConfinedFileUri(tmpRepo, '..env');
  assert.ok(dotDotEnv.file_uri?.startsWith('file://'), '..env inside repo must be valid');
  assert.equal(dotDotEnv.file_exists, true);

  const escapeUri = resolveConfinedFileUri(tmpRepo, path.join('..', path.basename(tmpOutside), 'secret.txt'));
  assert.equal(escapeUri.file_uri, null, 'Outside relative path must be rejected');

  // Test junction (works without admin on Windows) and file symlink (skip gracefully on EPERM)
  const junctionDir = path.join(tmpRepo, 'linked-outside-dir');
  let junctionCreated = false;
  try {
    fs.symlinkSync(tmpOutside, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
    junctionCreated = true;
    const jUri = resolveConfinedFileUri(tmpRepo, 'linked-outside-dir/secret.txt');
    assert.equal(jUri.file_uri, null, 'Junction/dir symlink escape must be rejected');
    assert.equal(jUri.file_exists, false);
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  } finally {
    if (junctionCreated) {
      try { fs.unlinkSync(junctionDir); } catch { /* ignore */ }
    }
  }

  // UTF-8 safe tail check
  const utf8File = path.join(tmpOutside, 'utf8.log');
  fs.writeFileSync(utf8File, 'prefix\n' + 'é'.repeat(200) + '\n', 'utf8');
  const tail = readBoundedTail(utf8File, 50);
  assert.equal(tail.truncated, true);
  assert.ok(!tail.content.includes('\uFFFD'), 'readBoundedTail must not produce broken UTF-8 replacement chars');

  // parseExecReportSummary errors truncation
  const repRes = parseExecReportSummary(
    Array.from({ length: 12 }, (_, i) => JSON.stringify({ type: 'error', error: `e-${i} sk-repsecret123456` })).join('\n')
  );
  assert.equal(repRes.errors_truncated, true);
  assert.equal(repRes.error_count, 12);
  assert.ok(!JSON.stringify(repRes).includes('sk-repsecret123456'));

  // derivePhase v3.5 coverage
  assert.equal(derivePhase({ status: 'INTEGRATION_ERROR' }, {}, false, []).phase_code, 'Phase 2');
  assert.equal(derivePhase({ status: 'INTEGRATION_ERROR' }, {}, false, []).tone, 'danger');
  assert.equal(derivePhase({ status: 'NOT_READY' }, {}, false, []).phase_code, 'Phase 2');
  assert.equal(derivePhase({ status: 'NOT_READY' }, {}, false, []).tone, 'danger');
  assert.equal(derivePhase({ status: 'BASELINE_CHECK_FAILED' }, {}, false, []).phase_code, 'Phase 1B');
  assert.equal(derivePhase({ status: 'GLOBAL_AUTH_ERROR' }, {}, false, []).tone, 'danger');
  assert.equal(derivePhase({ status: 'REPAIRING' }, {}, false, []).tone, 'warning');
  assert.equal(derivePhase({ status: 'LOCKED' }, {}, false, []).phase_code, 'Phase 2');

  // 1. Initialize
  const initRes = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'verify-mcp', version: '1.0.0' },
  });
  assert.equal(initRes.serverInfo?.version, '3.5.0');
  assert.ok(initRes.capabilities?.tools, 'Server must declare tools capability');
  assert.ok(initRes.capabilities?.resources, 'Server must declare resources capability');
  client.notify('notifications/initialized', {});

  // 2. Tools metadata
  const toolsRes = await client.request('tools/list', {});
  const openTool = toolsRes.tools.find((t) => t.name === 'open_duo_monitor');
  const snapTool = toolsRes.tools.find((t) => t.name === 'duo_monitor_snapshot');
  assert.ok(openTool, 'open_duo_monitor tool missing');
  assert.ok(snapTool, 'duo_monitor_snapshot tool missing');
  assert.equal(openTool._meta?.ui?.resourceUri, 'ui://opencode-duo/monitor.html');
  const entrypoints = openTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
  assert.equal(entrypoints.length, 1, 'Must declare exactly 1 entrypoint (aux_pane only)');
  assert.equal(entrypoints[0].type, 'aux_pane');
  assert.equal(openTool.annotations?.readOnlyHint, true);
  assert.deepEqual(snapTool._meta?.ui?.visibility, ['app']);
  assert.equal(snapTool.annotations?.readOnlyHint, true);

  // 3. Resources metadata & HTML verification
  const resList = await client.request('resources/list', {});
  assert.equal(resList.resources.length, 1);
  assert.equal(resList.resources[0].uri, 'ui://opencode-duo/monitor.html');
  assert.equal(resList.resources[0].mimeType, 'text/html;profile=mcp-app');
  assert.equal(resList.resources[0]._meta?.ui?.prefersBorder, false);

  const resRead = await client.request('resources/read', { uri: 'ui://opencode-duo/monitor.html' });
  const content = resRead.contents[0];
  assert.equal(content.mimeType, 'text/html;profile=mcp-app');
  const html = content.text;
  assert.ok(html.length > 1000, 'HTML bundle must be non-empty');
  assert.ok(Buffer.byteLength(html, 'utf8') < 500 * 1024, 'HTML must be under 500 KB budget');
  assert.ok(html.includes('Content-Security-Policy'), 'HTML must include CSP meta tag');
  assert.ok(!/<script[^>]+src\s*=\s*["']https?:/i.test(html), 'No external script src allowed');
  assert.ok(!/<link[^>]+href\s*=\s*["']https?:/i.test(html), 'No external link href allowed');

  // 4. Empty `{}` call (entrypoint launch)
  const emptyCall = await client.request('tools/call', { name: 'open_duo_monitor', arguments: {} });
  assert.ok(emptyCall.structuredContent?.ok, 'Empty open_duo_monitor({}) call must succeed');

  // 5. Read-only guarantee check before/after fixture calls
  const beforeTree = snapshotTreeState(tmpRepo);
  const beforeStatus = spawnSync('git', ['status', '--short'], { cwd: tmpRepo, encoding: 'utf8' }).stdout;

  const openRes = await client.request('tools/call', {
    name: 'open_duo_monitor',
    arguments: { cwd: tmpRepo, task_id: 'DEMO-01' },
  });
  const snapRes = await client.request('tools/call', {
    name: 'duo_monitor_snapshot',
    arguments: { cwd: tmpRepo, task_id: 'DEMO-01', iteration: 1 },
  });

  // Model-visible open_duo_monitor returns lean redacted metadata (no log tails)
  const openSc = openRes.structuredContent;
  assert.equal(openSc.task.iteration_data.logs_deferred, true);
  assert.equal(openSc.task.iteration_data.logs.test_log.exists, true);
  assert.equal(openSc.task.iteration_data.logs.test_log.content, '');
  assert.equal(openSc.task.iteration_data.exec_report.last_text, '');
  assert.equal(openSc.task.iteration_data.exec_report.errors.length, 0);

  // Full redacted log tails on app-only duo_monitor_snapshot
  const snapSc = snapRes.structuredContent;
  assert.equal(snapSc.task.iteration_data.logs_deferred, false);
  assert.ok(snapSc.task.iteration_data.logs.test_log.content.includes('FAIL: empty id'));
  assert.equal(snapSc.task.iteration_data.logs.a1_model_switch_log.exists, true);
  assert.ok(snapSc.task.iteration_data.logs.model_switch_log.content.includes('RECOVERY_COMPLETE'));
  assert.equal(snapSc.task.iteration_data.logs.a1_handoff_md.exists, true);
  assert.ok(snapSc.task.iteration_data.logs.handoff_md.content.includes('A1 Handoff'));
  assert.equal(snapSc.task.iteration_data.logs.a1_batch_progress_md.exists, true);
  assert.equal(snapSc.task.iteration_data.logs.baseline_check_log.exists, true);
  assert.equal(snapSc.task.iteration_data.logs.a1_peer_context_md.exists, true);
  assert.equal(snapSc.task.iteration_data.logs.a1_exec_report_summary.exists, true);
  assert.equal(snapSc.task.iteration_data.logs.exec_report_summary.truncated, true);
  assert.ok(snapSc.task.iterations.some((i) => i.number === 2), 'listIterations must discover agent-01/iter-02');

  // Verify secrets redacted from BOTH open_duo_monitor and duo_monitor_snapshot
  for (const [label, payload] of [['open_duo_monitor', openRes], ['duo_monitor_snapshot', snapRes]]) {
    const serialized = JSON.stringify(payload);
    for (const secret of [
      'sk-failoversecret123456',
      'supersecretbearertoken99',
      'sk-switchsecret999999',
      'stderrsecret123456',
      'tokensecret123456',
      'sk-errsecret123456',
      'sk-testlogsecret123456',
      'evalsecret987654',
    ]) {
      assert.ok(!serialized.includes(secret), `${label} leaked secret ${secret}`);
    }
  }

  for (const sc of [openSc, snapSc]) {
    assert.equal(sc.mode, 'active');
    assert.equal(sc.selected_task_id, 'DEMO-01');
    assert.equal(sc.task.phase.key, 'REWORK');
    assert.equal(sc.task.state.execution_mode, 'swarm');
    assert.equal(sc.task.swarm.execution_profile, 'full-swarm');
    assert.deepEqual(sc.task.swarm.phase1b_core_files, []);
    assert.equal(sc.task.state.audit_valid, true);
    assert.equal(sc.task.state.audit_iteration, 1);
    assert.equal(sc.task.state.strict_plan, true);
    assert.equal(sc.task.state.plan_verified, true);
    assert.equal(sc.task.state.final_decision_owner, 'USER');
    assert.equal(sc.task.state.baseline_check?.passed, true);
    assert.equal(sc.task.iteration_data.eval.findings.length, 3);
    assert.equal(sc.task.iteration_data.eval.findings[0].file_exists, true);
    assert.equal(sc.task.iteration_data.eval.findings[1].file_uri, null, 'Finding path traversal must produce null file_uri');
    assert.equal(sc.task.iteration_data.eval.findings[1].file_exists, false);
    assert.equal(sc.task.iteration_data.eval.findings[2].file_exists, false);
    assert.equal(sc.task.swarm.queue[1].status, 'COOLDOWN_TEMP');
    assert.equal(sc.task.swarm.queue[2].status, 'UNAVAILABLE_HARD');
    assert.equal(sc.task.swarm.queue[3].status, 'UNKNOWN', 'Non-string queue status must normalize to UNKNOWN');
    assert.equal(sc.task.swarm.integration.status, 'INTEGRATED');
    assert.equal(sc.task.history.some((h) => h.event === 'PLAN_APPROVED'), true);
    assert.equal(sc.task.history.some((h) => h.event === 'AUDIT_REJECTED'), true);
    assert.equal(sc.task.history.some((h) => h.event === 'EVAL_BLOCKED'), true);
    assert.equal(sc.task.history.some((h) => h.event === 'SWARM_RUN'), true);
    assert.equal(sc.task.history.some((h) => h.event === 'SWARM_INTEGRATION' && h.status === 'INTEGRATED'), true);
  }

  // 6. Single-lane mode check
  const singleRes = await client.request('tools/call', {
    name: 'duo_monitor_snapshot',
    arguments: { cwd: tmpRepo, task_id: 'SINGLE-01' },
  });
  assert.equal(singleRes.structuredContent.task.swarm.lane_mode, 'single');
  assert.equal(singleRes.structuredContent.task.swarm.agents.length, 1);

  // 7. Malicious foundation_commit injection blocked (F-09)
  const injectRes = await client.request('tools/call', {
    name: 'duo_monitor_snapshot',
    arguments: { cwd: tmpRepo, task_id: 'INJECT-01' },
  });
  assert.equal(fs.existsSync(injectedOut), false, 'foundation_commit injection MUST NOT create files');
  assert.equal(injectRes.structuredContent.task.git.invalid_base_commit, true);
  assert.equal(injectRes.structuredContent.task.git.base_commit, null);

  // 8. Broken result.json normalization (F-43)
  const brokenRes = await client.request('tools/call', {
    name: 'duo_monitor_snapshot',
    arguments: { cwd: tmpRepo, task_id: 'BROKEN-01' },
  });
  assert.equal(typeof brokenRes.structuredContent.task.swarm.integration.status, 'string');
  assert.equal(brokenRes.structuredContent.task.swarm.integration.rolled_back, true);
  assert.ok(!JSON.stringify(brokenRes).includes('sk-intsecret123456'));

  // 9. Negative argument tests (task_id & cwd)
  for (const badTaskId of ['../../etc/passwd', '.', '..', 'foo..bar', '.hidden', 'trailing.']) {
    const r = await client.request('tools/call', {
      name: 'duo_monitor_snapshot',
      arguments: { cwd: tmpRepo, task_id: badTaskId },
    });
    assert.equal(r.isError, true, `task_id "${badTaskId}" must be rejected`);
  }

  const missingCwdRes = await client.request('tools/call', {
    name: 'duo_monitor_snapshot',
    arguments: { cwd: path.join(tmpOutside, 'does-not-exist-xyz') },
  });
  assert.equal(missingCwdRes.isError, true, 'Nonexistent explicit cwd must error instead of silent fallback');

  const nullCwdRes = await client.request('tools/call', {
    name: 'duo_monitor_snapshot',
    arguments: { cwd: `${tmpRepo}\0evil` },
  });
  assert.equal(nullCwdRes.isError, true, 'cwd with null byte must be rejected');

  // 10. Client roots confinement (F-37)
  await rootsClient.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: { roots: {} },
    clientInfo: { name: 'verify-mcp-roots', version: '1.0.0' },
  });
  rootsClient.notify('notifications/initialized', {});
  const allowedRootCall = await rootsClient.request('tools/call', {
    name: 'open_duo_monitor',
    arguments: { cwd: tmpRepo, task_id: 'DEMO-01' },
  });
  assert.ok(!allowedRootCall.isError, 'cwd inside client roots must be allowed');
  const outsideRootCall = await rootsClient.request('tools/call', {
    name: 'open_duo_monitor',
    arguments: { cwd: tmpOutside },
  });
  assert.equal(outsideRootCall.isError, true, 'cwd outside client roots/recent must be blocked');

  // 11. Atomic recent-workspaces.json left no .tmp debris
  const dataEntries = fs.readdirSync(tmpData);
  assert.ok(dataEntries.includes('recent-workspaces.json'));
  assert.ok(!dataEntries.some((f) => f.endsWith('.tmp')), 'Atomic write must not leave .tmp files');

  // 12. Strict read-only check & stdout cleanliness
  const afterTree = snapshotTreeState(tmpRepo);
  const afterStatus = spawnSync('git', ['status', '--short'], { cwd: tmpRepo, encoding: 'utf8' }).stdout;
  assert.deepEqual(afterTree, beforeTree, 'Monitor must NEVER modify any file inside repository');
  assert.equal(afterStatus, beforeStatus, 'Monitor must NEVER change git status');
  assert.equal(client.stdoutProtocolErrors.length, 0, `Unexpected stdout noise: ${client.stdoutProtocolErrors.join('; ')}`);
  assert.equal(rootsClient.stdoutProtocolErrors.length, 0, `Unexpected roots stdout noise: ${rootsClient.stdoutProtocolErrors.join('; ')}`);

  process.stdout.write('PASS: All opencode-duo_monitor v3.5.0 MCP App & security assertions succeeded.\n');
} finally {
  client.close();
  rootsClient.close();
  fs.rmSync(tmpRepo, { recursive: true, force: true });
  fs.rmSync(tmpData, { recursive: true, force: true });
  fs.rmSync(tmpOutside, { recursive: true, force: true });
}
