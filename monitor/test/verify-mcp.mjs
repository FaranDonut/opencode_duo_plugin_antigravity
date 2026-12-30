#!/usr/bin/env node
/**
 * verify-mcp.mjs — End-to-end stdio JSON-RPC verification for opencode-duo_monitor (v3.6.0).
 * Verifies MCP App metadata, aux_pane-only entrypoint, app-only polling tool, HTML constraints,
 * security boundaries (SHA injection, file_uri confinement/symlink, task_id, cwd/roots, redaction),
 * swarm-path fidelity, single-lane mode, normalization, and strict read-only guarantee.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import {
  buildMonitorSnapshot,
  derivePhase,
  parseEvalMarkdown,
  parseExecReportSummary,
  parseModelSwitchEvents,
  parseSpecMarkdown,
  readBoundedTail,
  resolveConfinedFileUri,
} from '../lib/duo-reader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverScript = path.resolve(__dirname, '..', 'server.mjs');

class StdioMcpClient {
  constructor(args, { onRequest = null, env = null } = {}) {
    this.child = spawn(process.execPath, [serverScript, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(env ? { env: { ...process.env, ...env } } : {}),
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

  // AC status: canonical heading, bare-heading fallback, and bullet-only section (no table => no rows)
  const acCanon = parseEvalMarkdown(['## Acceptance Criteria Status', '| AC | Status | Evidence |', '| :--- | :--- | :--- |', '| AC-1 | PASS | ok |', '| AC-2 | `FAIL` | broken |', '', '## Findings'].join('\n'));
  assert.deepEqual(acCanon.ac_status.map((a) => `${a.ac}:${a.status}`), ['AC-1:PASS', 'AC-2:FAIL']);
  const acBare = parseEvalMarkdown(['## Acceptance Criteria', '| AC | Status | Summary |', '| --- | --- | --- |', '| AC-1 | PASS | ok |', '', '## Findings Disposition'].join('\n'));
  assert.deepEqual(acBare.ac_status.map((a) => `${a.ac}:${a.status}`), ['AC-1:PASS'], 'bare heading with AC table must parse');
  const acBullets = parseEvalMarkdown(['## Acceptance Criteria', '- [ ] **AC-1:** thing'].join('\n'));
  assert.equal(acBullets.ac_status.length, 0, 'bullet-only section must yield no status rows');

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

  // Terminal Phase 3B precedence & active guard preservation
  assert.deepEqual(
    {
      key: derivePhase({ status: 'PASS' }, {}, false, ['src/contract.ts']).key,
      phase_code: derivePhase({ status: 'PASS' }, {}, false, ['src/contract.ts']).phase_code,
      step_index: derivePhase({ status: 'PASS' }, {}, false, ['src/contract.ts']).step_index,
      tone: derivePhase({ status: 'PASS' }, {}, false, ['src/contract.ts']).tone,
    },
    { key: 'PASS', phase_code: 'Phase 3B', step_index: 4, tone: 'success' }
  );
  assert.equal(derivePhase({ status: 'PASS' }, {}, true, []).key, 'PASS');
  assert.equal(derivePhase({ status: 'PASS' }, {}, true, []).phase_code, 'Phase 3B');
  assert.equal(derivePhase({ status: 'REJECT' }, {}, false, ['src/contract.ts']).key, 'REJECT');
  assert.equal(derivePhase({ status: 'REJECT' }, {}, false, ['src/contract.ts']).phase_code, 'Phase 3B');
  assert.equal(derivePhase({ status: 'REJECT' }, {}, false, ['src/contract.ts']).step_index, 4);
  assert.equal(derivePhase({ status: 'EXECUTED', iteration: 1 }, {}, false, ['src/contract.ts']).key, 'GUARD_BLOCKED');
  assert.equal(derivePhase({ status: 'EXECUTED', iteration: 1 }, {}, false, ['src/contract.ts']).tone, 'danger');
  assert.equal(
    derivePhase({ status: 'EXECUTED', iteration: 1, last_verify: { iteration: 1, passed: true }, audit_valid: false }, {}, false, []).key,
    'AUDITING'
  );
  assert.equal(
    derivePhase({ status: 'EXECUTED', iteration: 1, last_verify: { iteration: 1, passed: true }, audit_valid: false }, {}, false, []).phase_code,
    'Phase 3A'
  );
  assert.equal(
    derivePhase({ status: 'EXECUTED', iteration: 1, last_verify: { iteration: 1, passed: true }, audit_valid: false }, {}, false, []).step_index,
    3
  );
  assert.equal(
    derivePhase({ status: 'EXECUTED', iteration: 1, last_verify: { iteration: 1, passed: true }, audit_valid: true, audit_iteration: 1 }, {}, false, []).key,
    'AWAITING_DECISION'
  );
  assert.equal(
    derivePhase({ status: 'EXECUTED', iteration: 1, last_verify: { iteration: 1, passed: true }, audit_valid: true, audit_iteration: 1 }, {}, false, []).phase_code,
    'Phase 3B'
  );
  assert.equal(
    derivePhase({ status: 'EXECUTED', iteration: 1, last_verify: { iteration: 1, passed: true }, audit_valid: true, audit_iteration: 1 }, {}, false, []).step_index,
    4
  );

  // 1. Initialize
  const initRes = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'verify-mcp', version: '1.0.0' },
  });
  assert.equal(initRes.serverInfo?.version, '3.6.0');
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

  // 13. M-08 / M-20: In-memory esbuild SHA-256 parity check + DUO_MONITOR_HTML env override check
  const monDir = path.resolve(__dirname, '..');
  const srcDir = path.join(monDir, 'src');
  const distHtmlPath = path.join(monDir, 'dist', 'monitor.html');
  const builtRes = await esbuild.build({
    entryPoints: [path.join(srcDir, 'app.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    write: false,
  });
  const rebuiltHtml = fs.readFileSync(path.join(srcDir, 'index.html'), 'utf8')
    .replace('/*__CSS__*/', () => fs.readFileSync(path.join(srcDir, 'styles.css'), 'utf8').replace(/<\/style/gi, '<\\/style'))
    .replace('/*__JS__*/', () => builtRes.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  const distHtml = fs.readFileSync(distHtmlPath, 'utf8');
  const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
  assert.equal(sha(rebuiltHtml), sha(distHtml), 'dist/monitor.html SHA-256 must match src/ build (run npm run build)');

  const overrideMissingClient = new StdioMcpClient([`--data-dir=${tmpData}`], {
    env: { DUO_MONITOR_HTML: path.join(tmpOutside, 'missing-override.html') },
  });
  try {
    await overrideMissingClient.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-override', version: '1.0.0' } });
    overrideMissingClient.notify('notifications/initialized', {});
    await assert.rejects(
      () => overrideMissingClient.request('resources/read', { uri: 'ui://opencode-duo/monitor.html' }),
      /not found/i,
      'Missing DUO_MONITOR_HTML override must fail loudly'
    );
    assert.ok(overrideMissingClient.stderr.includes('DUO_MONITOR_HTML override'), 'Server must log DUO_MONITOR_HTML override usage');
  } finally {
    overrideMissingClient.close();
  }

  // 14. M-14: Real pure-Node DOM render smoke test executing compiled app.ts + CSS/HTML contracts
  for (const needle of [
    'Switch Limit',
    'Swarm FAIL',
    'Stale / offline',
    'Retry now',
    'Metric legend',
    'Failover & events',
    'lane-progress',
    'scroll-padding-top',
    'container-type: inline-size',
    'prefers-reduced-motion: reduce',
    '::-webkit-progress-value',
    '::-moz-progress-bar',
    'role="status" aria-atomic="true"',
    'flex-wrap: wrap',
    'text-overflow: ellipsis',
    'Back to active',
    'No iterations yet',
  ]) {
    assert.ok(distHtml.includes(needle), `dist/monitor.html missing UI/UX contract marker: ${needle}`);
  }
  assert.ok(!distHtml.includes('id="phase-actor" class="phase-actor meta-muted" aria-live='), 'Only one live region should be active');
  assert.ok(!/\bexport\s*\{/.test(distHtml), 'IIFE browser bundle must NOT emit export{...}');
  assert.ok(!distHtml.includes('type="module"'), 'IIFE script tag must not require type="module"');
  assert.ok(distHtml.includes('[hidden]'), 'CSS must include explicit [hidden] rule');
  assert.ok(distHtml.includes('display: none !important'), 'CSS [hidden] rule must enforce display: none !important');
  assert.ok(!/<[^>]*hidden="until-found"/i.test(distHtml), 'No hidden="until-found" attribute should remain on tabpanels');

  // Lightweight pure-Node fake DOM to execute real renderSnapshot/updateSyncStatusBar/scheduleNextPoll
  const makeFakeNode = (tag, id = '') => {
    const classes = new Set();
    const attrs = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      id,
      _text: '',
      children: [],
      options: [],
      dataset: {},
      style: {},
      hidden: false,
      disabled: false,
      title: '',
      value: '',
      max: 100,
      tabIndex: 0,
      get className() { return Array.from(classes).join(' '); },
      set className(v) {
        classes.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
      },
      classList: {
        add: (...cs) => cs.filter(Boolean).forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          const has = classes.has(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) classes.add(c); else classes.delete(c);
          return next;
        },
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => {
        attrs.set(k, String(v));
        if (k === 'id') node.id = String(v);
        if (k === 'class') node.className = String(v);
        if (k === 'hidden') node.hidden = true;
      },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => {
        attrs.delete(k);
        if (k === 'hidden') node.hidden = false;
      },
      addEventListener: () => {},
      append: (...items) => {
        for (const it of items) {
          if (it && typeof it === 'object') {
            node.children.push(it);
            if (it.tagName === 'OPTION') node.options.push(it);
          } else if (it !== undefined && it !== null) {
            node.children.push({ nodeType: 3, textContent: String(it), children: [] });
          }
        }
      },
      replaceChildren: (...items) => {
        node.children = [];
        node.options = [];
        node._text = '';
        node.append(...items);
      },
      get textContent() {
        if (node.children.length === 0) return node._text;
        return node.children.map((c) => c.textContent || '').join('');
      },
      set textContent(v) {
        node.children = [];
        node.options = [];
        node._text = String(v ?? '');
      },
      querySelectorAll: (sel) => {
        const out = [];
        const match = (n) => {
          if (!n || n.nodeType !== 1) return false;
          if (sel.startsWith('.')) return n.classList?.contains(sel.slice(1));
          if (sel.startsWith('#')) return n.id === sel.slice(1);
          if (sel === '[data-cooldown-until]') return Boolean(n.dataset?.cooldownUntil);
          if (sel === '[role="tab"]') return n.getAttribute('role') === 'tab';
          if (sel === '#pipeline-stepper li') return n.tagName === 'LI' && n.dataset?.step !== undefined;
          return n.tagName === sel.toUpperCase();
        };
        const walk = (root) => {
          for (const ch of root.children || []) {
            if (ch.nodeType === 1) {
              if (match(ch)) out.push(ch);
              walk(ch);
            }
          }
        };
        walk(node);
        return out;
      },
      focus: () => {},
      scrollIntoView: () => {},
    };
    return node;
  };

  const domById = new Map();
  const bodyNode = makeFakeNode('body');
  const srcHtml = fs.readFileSync(path.join(srcDir, 'index.html'), 'utf8');
  for (const bm of srcHtml.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/gi)) {
    const label = bm[1].replace(/<[^>]+>/g, ' ').trim();
    assert.ok(!/\b(create|delete|remove|save|destroy)\b/i.test(label), `Read+Update monitor must not expose CRUD button: "${label}"`);
  }
  for (const m of srcHtml.matchAll(/\bid="([^"]+)"/g)) {
    if (!domById.has(m[1])) {
      const n = makeFakeNode(m[1].includes('select') ? 'select' : 'div', m[1]);
      domById.set(m[1], n);
      bodyNode.append(n);
    }
  }
  const scheduledDelays = [];
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origNoInit = globalThis.__DUO_TEST_NO_AUTO_INIT__;
  const testBuild = await esbuild.build({
    entryPoints: [path.join(srcDir, 'app.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['es2022'],
    write: false,
  });
  const tmpAppMjs = path.join(tmpOutside, 'app-render-smoke.mjs');
  fs.writeFileSync(tmpAppMjs, testBuild.outputFiles[0].text, 'utf8');
  try {
    globalThis.__DUO_TEST_NO_AUTO_INIT__ = true;
    globalThis.document = {
      hidden: false,
      body: bodyNode,
      getElementById: (id) => domById.get(id) || null,
      createElement: (tag) => makeFakeNode(tag),
      createElementNS: (_ns, tag) => makeFakeNode(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? ''), children: [] }),
      querySelectorAll: (sel) => bodyNode.querySelectorAll(sel),
      addEventListener: () => {},
    };
    globalThis.window = {
      setTimeout: (_fn, ms) => { scheduledDelays.push(ms); return scheduledDelays.length; },
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      addEventListener: () => {},
    };
    const appMod = await import(pathToFileURL(tmpAppMjs).href);
    const baseSnap = (agentOverrides = {}, taskOverrides = {}, snapOverrides = {}) => ({
      ok: true,
      generated_at: '2026-12-29T12:00:00Z',
      mode: 'active',
      reason: null,
      workspace: 'C:/repo',
      available_workspaces: [],
      tasks: [{ task_id: 'T-RENDER', status: 'STOP_ESCALATION', iteration: 2, lock_active: false, updated_at: null }],
      selected_task_id: 'T-RENDER',
      warnings: [],
      task: {
        task_id: 'T-RENDER',
        state: {
          task_id: 'T-RENDER',
          cwd: 'C:/repo',
          execution_mode: 'swarm',
          model: 'opencode/deepseek-v4.1-flash-free',
          max_rework: null,
          rework_count: 1,
          iteration: 2,
          status: 'MODEL_SWITCH_LIMIT_REACHED',
          frozen_files: [],
          open_findings: [],
          last_verify: null,
          last_error: null,
          updated_at: null,
          ...taskOverrides.state,
        },
        failover: { state: 'STOP_ESCALATION', primary_model: null, fallback_model: null, active_model: null, primary_status: 'FAILED', fallback_status: 'FAILED', retry_count: 0, failover_count: 3, last_category: 'STALL_TIMEOUT', last_reason: null, last_switch_at: null, recovery_file: null, git_checkpoint_available: true },
        swarm: {
          enabled: true,
          lane_mode: 'dual',
          ownership_sha256: null,
          ownership: null,
          agents: [
            {
              agent_id: 'agent-01',
              status: 'MODEL_SWITCH_LIMIT_REACHED',
              failover_state: 'STOP_ESCALATION',
              primary_model: 'opencode/deepseek-v4.1-flash-free',
              active_model: 'opencode/flint-v1.1-free',
              used_fallback: true,
              retry_count: 0,
              repair_count: 1,
              failover_count: 3,
              checkpoint_resets: 2,
              editable_files: ['src/a.js', 'src/b.js', 'src/c.js'],
              changed_files: ['src/a.js'],
              frozen_violations: [],
              ownership_violations: [],
              total_batches: 3,
              completed_batches: 1,
              last_operation: 'read: C:/very/long/worktree/path/scripts/deep/nested/run_titanic_pipeline.py',
              last_category: 'STALL_TIMEOUT',
              last_reason: 'Reached 3/3 switches',
              last_error: null,
              grace_extended: true,
              stall_grace_extended: true,
              grace_extra_sec: 60,
              stall_grace_sec: 150,
              failover_events: [{ ts: '2026-12-29T11:59:00Z', agent_id: 'agent-01', state: 'FALLBACK_ACTIVE', event: 'STALL_GRACE', from: 'deepseek', to: 'flint', category: 'STALL_TIMEOUT', reason: 'In-flight silent work stall grace (+150s)' }],
              recovery_file: null,
              lock_active: false,
              elapsed_sec: 1471,
              ...agentOverrides.a1,
            },
            {
              agent_id: 'agent-02',
              status: 'READY',
              failover_state: 'PRIMARY_ACTIVE',
              primary_model: 'opencode/muse-ember-1.1-free',
              active_model: 'opencode/muse-ember-1.1-free',
              used_fallback: false,
              retry_count: 0,
              repair_count: 0,
              failover_count: 0,
              checkpoint_resets: 0,
              editable_files: ['src/d.js'],
              changed_files: ['src/d.js'],
              frozen_violations: [],
              ownership_violations: [],
              total_batches: 1,
              completed_batches: 1,
              last_operation: null,
              last_category: null,
              last_reason: null,
              last_error: null,
              recovery_file: null,
              lock_active: false,
              ...agentOverrides.a2,
            },
          ],
          queue: [],
          integration: null,
          ...taskOverrides.swarm,
        },
        history: [],
        lock: { exists: false, active: false, stale: false, pid: null, owner: null, started_at: null, elapsed_sec: 0 },
        phase: { key: 'MODEL_SWITCH_LIMIT_REACHED', step_index: 2, label: 'Model Switch Cap', tone: 'danger' },
        spec: {
          exists: true,
          objective: 'Smoke test',
          frozen_files: [],
          editable_files: [],
          merged_acceptance_criteria: [{ id: 'AC-1', checked: false, text: 'Works', eval_status: 'PASS', eval_evidence: 'ok' }],
          ac_eval_source_iteration: 1,
          ac_parse_warning: 'Unrecognized AC format in eval.md',
          verification_commands: [],
          ...taskOverrides.spec,
        },
        git: { is_git_repo: true, expected_branch: 'main', current_branch: 'main', branch_mismatch: false, base_commit: 'abcdef1234', diff_stat: '', total_changed_files: 0, truncated: false, files: [], live_frozen_violations: [] },
        iterations: [{ number: 1, name: 'iter-01' }, { number: 2, name: 'iter-02' }],
        selected_iteration: 1,
        is_historical_iteration: true,
        ac_eval_source_iteration: 1,
        warnings: [{ code: 'CORRUPT_JSON', scope: 'ownership.json', message: 'corrupt test', severity: 'error' }],
        iteration_data: {
          number: 1,
          name: 'iter-01',
          logs_deferred: false,
          eval: { exists: true, diff_basis: null, verify_cmd: null, test_log: null, reviewer: null, decision_maker: null, decision: null, ac_parse_warning: 'Unrecognized AC format in eval.md', findings: [] },
          logs: {},
          ...taskOverrides.iteration_data,
        },
        ...taskOverrides.root,
      },
      ...snapOverrides,
    });

    // Render 1: Terminal failed lane + historical banner + warnings + AC source/warning + max_rework=null
    scheduledDelays.length = 0;
    appMod.renderSnapshot(baseSnap());
    const lanesHtmlText = domById.get('swarm-lanes-grid').textContent;
    const pills = domById.get('swarm-lanes-grid').querySelectorAll('.model-status-pill');
    assert.equal(pills[0].textContent, 'Switch Limit', 'Terminal status pill must use friendly label');
    assert.equal(pills[0].title, 'MODEL_SWITCH_LIMIT_REACHED');
    assert.equal(pills[0].dataset.status, 'MODEL_SWITCH_LIMIT_REACHED');
    const progs = domById.get('swarm-lanes-grid').querySelectorAll('progress');
    assert.equal(progs.length, 2);
    assert.ok(progs[0].classList.contains('state-danger'), 'Failed lane progress bar must have state-danger');
    assert.ok((progs[0].getAttribute('aria-label') || '').includes('stopped'), 'Failed lane progress aria-label must mention stopped');
    assert.ok(lanesHtmlText.includes('Stopped at 1/3'));
    assert.equal(domById.get('swarm-lanes-grid').querySelectorAll('.live-grace-chip').length, 0, 'Terminal lane must NOT show live grace chip');
    const timelines = domById.get('swarm-lanes-grid').querySelectorAll('.timeline-disclosure');
    assert.equal(timelines.length, 1);
    assert.ok(timelines[0].textContent.includes('+60s wall grace'));
    assert.ok(timelines[0].textContent.includes('+150s stall grace'));
    assert.ok(timelines[0].textContent.includes('STALL_GRACE'));
    assert.equal(domById.get('integration-badge').textContent, 'Swarm FAIL');
    const bannersText = domById.get('banner-stack').textContent;
    assert.ok(bannersText.includes('Back to active (iter-02)'));
    assert.ok(bannersText.includes('corrupt test'));
    assert.equal(domById.get('ac-source-badge').hidden, true, 'Matching AC source iter must hide from-iter badge');
    assert.equal(domById.get('ac-warning-box').hidden, false);
    assert.equal(domById.get('kpi-rework').textContent, '1', 'max_rework=null must not render /0 or /null');
    assert.ok(!domById.get('meta-kv').textContent.includes('/0') && !domById.get('meta-kv').textContent.includes('null'));
    assert.equal(scheduledDelays[scheduledDelays.length - 1], 8000, 'M-18: all-terminal swarm must drop to 8000ms idle poll');

    // Render 1b: M-23 borrowed AC source badge (selected_iteration=2, ac_eval_source_iteration=1)
    appMod.renderSnapshot(baseSnap({}, { root: { selected_iteration: 2, is_historical_iteration: false, ac_eval_source_iteration: 1 } }));
    assert.equal(domById.get('ac-source-badge').hidden, false, 'Borrowed AC source iter must show from-iter badge');
    assert.equal(domById.get('ac-source-badge').textContent, 'from iter-01');

    // Render 2: Active RUNNING lane shows live grace chip & #integration-badge = Running
    appMod.renderSnapshot(baseSnap({ a1: { status: 'RUNNING', lock_active: true } }));
    assert.equal(domById.get('swarm-lanes-grid').querySelectorAll('.live-grace-chip').length, 1, 'Running lane must show live grace chip');
    assert.equal(domById.get('integration-badge').textContent, 'Running');

    // Render 3: Both READY -> Integrating; both INITIALIZED -> PENDING; selected_iteration=null -> No iterations yet
    appMod.renderSnapshot(baseSnap({ a1: { status: 'READY' }, a2: { status: 'READY' } }));
    assert.equal(domById.get('integration-badge').textContent, 'Integrating');
    appMod.renderSnapshot(baseSnap(
      { a1: { status: 'INITIALIZED' }, a2: { status: 'INITIALIZED' } },
      { root: { iterations: [], selected_iteration: null, is_historical_iteration: false, iteration_data: { number: null, name: null, eval: { exists: false, findings: [] }, logs: {} } } }
    ));
    assert.equal(domById.get('integration-badge').textContent, 'PENDING');
    assert.ok(domById.get('findings-iter-pills').textContent.includes('No iterations yet'));

    const tabAttr = (tab, panel) => ({ tab, panel, text: '' });
    // Wire tab elements with dataset.tab so selectTab toggles aria-selected & panel.hidden
    for (const [tId, tName] of [['tab-overview', 'overview'], ['tab-findings', 'findings'], ['tab-logs', 'logs'], ['tab-diff', 'diff']]) {
      const tEl = domById.get(tId);
      if (tEl) {
        tEl.setAttribute('role', 'tab');
        tEl.dataset.tab = tName;
      }
    }
    assert.ok(tabAttr);
    for (const tName of ['overview', 'findings', 'logs', 'diff']) {
      appMod.selectTab(tName);
      for (const other of ['overview', 'findings', 'logs', 'diff']) {
        assert.equal(domById.get(`panel-${other}`).hidden, other !== tName, `selectTab(${tName}) panel-${other}.hidden`);
        assert.equal(domById.get(`tab-${other}`).getAttribute('aria-selected'), String(other === tName), `selectTab(${tName}) tab-${other} aria-selected`);
      }
    }

    // Copy & Paste fallbacks when navigator.clipboard is rejected/missing
    const origNav = globalThis.navigator;
    let execCalled = false;
    globalThis.document.execCommand = (cmd) => { execCalled = cmd === 'copy'; return true; };
    Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async () => { throw new Error('blocked'); }, readText: async () => { throw new Error('blocked'); } } }, configurable: true });
    try {
      const fakeBtn = makeFakeNode('button');
      fakeBtn.textContent = 'Copy';
      const modeExec = await appMod.copyTextWithFallback('demo-copy-text', fakeBtn, null);
      assert.equal(modeExec, 'execCommand');
      assert.equal(execCalled, true);
      assert.equal(fakeBtn.textContent, 'Copied!');

      globalThis.document.execCommand = () => false;
      const modeSel = await appMod.copyTextWithFallback('demo-copy-text', fakeBtn, makeFakeNode('pre'));
      assert.equal(modeSel, 'selected');

      const fakeInput = makeFakeNode('input');
      let focused = false;
      fakeInput.focus = () => { focused = true; };
      fakeInput.select = () => {};
      const pasteMode = await appMod.pasteTextWithFallback(fakeInput, makeFakeNode('button'));
      assert.equal(pasteMode, 'manual');
      assert.equal(focused, true);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true });
    }

    // Render 4: M-15 stale/offline status bar & exponential backoff
    appMod.uiState.consecutiveErrors = 2;
    appMod.uiState.lastSuccessAt = '2026-12-29T12:00:00Z';
    appMod.uiState.lastErrorMsg = 'boom';
    appMod.updateSyncStatusBar();
    assert.equal(domById.get('sync-status-bar').hidden, false);
    assert.ok(domById.get('sync-status-text').textContent.includes('Stale / offline'));
    scheduledDelays.length = 0;
    appMod.scheduleNextPoll();
    assert.equal(scheduledDelays[0], 6000, '2 consecutive errors must backoff to 6000ms');
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.__DUO_TEST_NO_AUTO_INIT__ = origNoInit;
    fs.rmSync(tmpAppMjs, { force: true });
  }

  // 15. M-09 / M-10: Spec AC multi-format + collision-free IDs + fenced-block ignore
  const parsedSpec = parseSpecMarkdown([
    '## Acceptance Criteria',
    '- [x] **AC-2:** Explicit AC-2 listed first',
    '- Auto bullet item without ID',
    '1. Numbered item without checkbox',
    '2. [ ] **AC-5:** Numbered checkbox with explicit ID',
    '```markdown',
    '- [ ] AC-99: Inside code fence must be ignored',
    '```',
    '| AC | Requirement |',
    '| --- | --- |',
    '| AC-4 | Table row requirement |',
  ].join('\n'));
  const acIds = parsedSpec.acceptance_criteria.map((a) => a.id);
  assert.equal(new Set(acIds).size, acIds.length, `AC IDs must never collide: ${acIds.join(', ')}`);
  assert.ok(acIds.includes('AC-2') && acIds.includes('AC-4') && acIds.includes('AC-5'), `Missing explicit AC IDs: ${acIds}`);
  assert.ok(!acIds.includes('AC-99'), 'Code-fenced AC must be ignored');
  assert.equal(parsedSpec.acceptance_criteria.length, 5);

  // 16. M-11: eval.md AC bullet fallback + unrecognized format warning
  const evalBulletAc = parseEvalMarkdown(['## Acceptance Criteria Status', '- AC-1: PASS — unit test green', '- AC-2: FAIL — throws wrong error'].join('\n'));
  assert.deepEqual(evalBulletAc.ac_status.map((a) => `${a.ac}:${a.status}`), ['AC-1:PASS', 'AC-2:FAIL']);
  assert.equal(evalBulletAc.ac_parse_warning, null);
  const evalBadAc = parseEvalMarkdown(['## Acceptance Criteria Status', 'Everything looks good overall (freeform prose, no table or bullets).'].join('\n'));
  assert.equal(evalBadAc.ac_status.length, 0);
  assert.ok(evalBadAc.ac_parse_warning, 'Unrecognized AC section must emit ac_parse_warning');

  // 17. M-01 / M-03 / M-07 / M-19 / M-22 / M-23 / M-24 / M-25 / M-29 / M-30 / M-31 reader regressions
  assert.equal(
    derivePhase({ status: 'EXECUTED', iteration: 0, last_verify: { iteration: 0, passed: true }, audit_valid: true, audit_iteration: 0 }, {}, false, []).key,
    'AWAITING_VERIFY',
    'M-25: iter 0 must never be treated as verified/audited'
  );
  const parsedSwitch = parseModelSwitchEvents([
    '[2026-12-29T10:00:00Z] state=RUNNING event=SOFT_GRACE from=a to=a category=TIMEOUT reason=Active-tool soft grace (+60s) sk-switchtok123456',
    '[2026-12-29T10:01:00Z] state=FALLBACK_ACTIVE event=STALL_GRACE from=a to=b category=STALL_TIMEOUT reason=In-flight silent work stall grace (+150s)',
  ].join('\n'), 'agent-01', 20);
  assert.equal(parsedSwitch.length, 2);
  assert.equal(parsedSwitch[0].event, 'SOFT_GRACE');
  assert.ok(!parsedSwitch[0].reason.includes('sk-switchtok123456'));

  // Build isolated regression fixture repo for M-01, M-03, M-19, M-22, M-23, M-24, M-29, M-30
  const regRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-mon-reg-'));
  try {
    const regLoop = path.join(regRepo, '.duo-loop');
    // Planning task at iteration 0 with missing max_rework and redacted last_operation
    const planDir = path.join(regLoop, 'PLAN-00');
    fs.mkdirSync(path.join(planDir, 'agent-01'), { recursive: true });
    fs.writeFileSync(path.join(planDir, 'state.json'), JSON.stringify({
      task_id: 'PLAN-00',
      execution_mode: 'swarm',
      status: 'INITIALIZED',
      iteration: 0,
      rework_count: 1,
      updated_at: '2026-12-29T12:00:00Z',
    }));
    fs.writeFileSync(path.join(planDir, 'ownership.json'), '{corrupt json!!!');
    fs.writeFileSync(path.join(planDir, 'agent-01', 'state.json'), JSON.stringify({
      agent_id: 'agent-01',
      status: 'RUNNING',
      last_operation: 'bash: curl -H "Authorization: Bearer lastopsecret999"',
      grace_extended: true,
      stall_grace_extended: true,
      last_reason: 'In-flight silent work stall grace (+120s) granted during batch-01',
    }));
    const snapPlan = buildMonitorSnapshot({ cwd: regRepo, taskId: 'PLAN-00' });
    assert.equal(snapPlan.task.selected_iteration, null, 'M-24: iter 0 with no iter dirs must yield selected_iteration=null');
    assert.equal(snapPlan.task.iteration_data.name, null);
    assert.equal(snapPlan.task.state.max_rework, null, 'M-29: missing max_rework must be null');
    assert.ok(!snapPlan.task.swarm.agents[0].last_operation.includes('lastopsecret999'), 'M-01: last_operation must be redacted');
    assert.equal(snapPlan.task.swarm.agents[0].stall_grace_sec, 120, 'M-03/M-31: fallback stall_grace_sec parsed from last_reason');
    assert.ok(snapPlan.warnings.some((w) => w.code === 'CORRUPT_JSON' && w.scope.includes('ownership.json')), 'M-19: corrupt ownership.json must emit CORRUPT_JSON warning');

    // M-30: requesting nonexistent task_id emits REQUESTED_TASK_MISSING warning
    const snapMissing = buildMonitorSnapshot({ cwd: regRepo, taskId: 'NO-SUCH-TASK' });
    assert.equal(snapMissing.requested_task_missing, true);
    assert.ok(snapMissing.warnings.some((w) => w.code === 'REQUESTED_TASK_MISSING'));

    // M-22 / M-23: historical iteration flag & AC fallback source warning
    const histDir = path.join(regLoop, 'HIST-01');
    fs.mkdirSync(path.join(histDir, 'iter-01'), { recursive: true });
    fs.mkdirSync(path.join(histDir, 'iter-02'), { recursive: true });
    fs.writeFileSync(path.join(histDir, 'state.json'), JSON.stringify({
      task_id: 'HIST-01',
      status: 'REWORK',
      iteration: 2,
      max_rework: 3,
      rework_count: 1,
      updated_at: '2026-12-29T13:00:00Z',
    }));
    fs.writeFileSync(path.join(histDir, 'spec.md'), '## Acceptance Criteria\n- [ ] **AC-1:** Works\n');
    fs.writeFileSync(path.join(histDir, 'iter-01', 'eval.md'), '## Acceptance Criteria Status\n| AC | Status | Evidence |\n| --- | --- | --- |\n| AC-1 | PASS | old |\n');
    const snapActive2 = buildMonitorSnapshot({ cwd: regRepo, taskId: 'HIST-01' });
    assert.equal(snapActive2.task.is_historical_iteration, false);
    assert.equal(snapActive2.task.ac_eval_source_iteration, 1, 'M-23: borrowed AC source must report iter 1');
    assert.ok(snapActive2.warnings.some((w) => w.code === 'AC_FALLBACK_SOURCE'));
    const snapHist1 = buildMonitorSnapshot({ cwd: regRepo, taskId: 'HIST-01', iteration: 1 });
    assert.equal(snapHist1.task.selected_iteration, 1);
    assert.equal(snapHist1.task.is_historical_iteration, true, 'M-22: viewing iter-01 while state.iteration=2 must set is_historical_iteration=true');
  } finally {
    fs.rmSync(regRepo, { recursive: true, force: true });
  }

  process.stdout.write('PASS: All opencode-duo_monitor v3.6.0 MCP App, UI/UX, parity & security assertions succeeded.\n');
} finally {
  client.close();
  rootsClient.close();
  fs.rmSync(tmpRepo, { recursive: true, force: true });
  fs.rmSync(tmpData, { recursive: true, force: true });
  fs.rmSync(tmpOutside, { recursive: true, force: true });
}
