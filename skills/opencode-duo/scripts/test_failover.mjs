#!/usr/bin/env node
/**
 * test_failover.mjs — End-to-end tests for DeepSeek primary -> MiMo emergency failover.
 * Uses a temporary git repo and a mock OpenCode CLI passed via OPENCODE_BIN.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyAttemptFailure, extractRawRetryAfterMs, extractRetryAfterMs, extractUsageCostUsd, redactSecrets } from './failover_controller.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNNER = path.join(__dirname, 'opencode_runner.mjs');
const PRIMARY = 'opencode/deepseek-v4.1-flash-free';
const FALLBACK = 'opencode/muse-ember-1.1-free';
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
  git('init', '-b', 'feat/failover-test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'frozen.js'), 'export const FROZEN = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'work.js'), 'export const work = () => 0;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.duo-loop/\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'chore: foundation baseline');
}

function createMockBin(tmpRoot) {
  const mockScript = path.join(tmpRoot, 'mock_opencode.mjs');
  const scriptSrc = `
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const scenarioFile = process.env.MOCK_SCENARIO_FILE;
const callsFile = process.env.MOCK_CALLS_FILE;
const cwd = process.cwd();

if (args[0] === '--version') {
  console.log('opencode mock 2.0.0');
  process.exit(0);
}
if (args[0] === 'models') {
  console.log('${PRIMARY}');
  console.log('${FALLBACK}');
  process.exit(0);
}

const getFlag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
};

const model = getFlag('--model');
const session = getFlag('--session');
const file = getFlag('--file');
const calls = fs.existsSync(callsFile) ? JSON.parse(fs.readFileSync(callsFile, 'utf8')) : [];
const callIndex = calls.length;
calls.push({ index: callIndex, model, session, file, args });
fs.writeFileSync(callsFile, JSON.stringify(calls, null, 2), 'utf8');

const steps = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
const step = steps[Math.min(callIndex, steps.length - 1)];

if (step.editFile) {
  const full = path.join(cwd, step.editFile);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, step.editContent ?? '// edited\\n', 'utf8');
}
if (step.stdout) {
  process.stdout.write(step.stdout);
}
if (step.stderr) {
  process.stderr.write(step.stderr);
}
if (step.sleepMs) {
  setTimeout(() => process.exit(step.exitCode ?? 0), step.sleepMs);
} else {
  process.exit(step.exitCode ?? 0);
}
`;
  fs.writeFileSync(mockScript, scriptSrc.trimStart(), 'utf8');

  if (IS_WIN) {
    const cmdShim = path.join(tmpRoot, 'mock_opencode.cmd');
    fs.writeFileSync(cmdShim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
    return cmdShim;
  }
  const shShim = path.join(tmpRoot, 'mock_opencode.sh');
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
    throw new Error(`Runner produced non-JSON output (exit=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  }
  return { exitCode: res.status, json, stderr: res.stderr };
}

function setupTask(tmpRoot, mockBin, taskId) {
  const repoDir = path.join(tmpRoot, `repo-${taskId}`);
  fs.mkdirSync(repoDir, { recursive: true });
  initGitRepo(repoDir);
  const scenarioFile = path.join(tmpRoot, `scenario-${taskId}.json`);
  const callsFile = path.join(tmpRoot, `calls-${taskId}.json`);
  const env = {
    OPENCODE_BIN: mockBin,
    MOCK_SCENARIO_FILE: scenarioFile,
    MOCK_CALLS_FILE: callsFile,
  };

  const initRes = runRunner(
    ['init', '--cwd', repoDir, '--task', taskId, '--frozen-files', 'src/frozen.js'],
    env
  );
  assert.equal(initRes.exitCode, 0, `init failed: ${JSON.stringify(initRes.json)}`);

  const taskDir = path.join(repoDir, '.duo-loop', taskId);
  const specPath = path.join(taskDir, 'spec.md');
  const handoffPath = path.join(taskDir, 'iter-01', 'handoff.md');
  fs.writeFileSync(specPath, `# Spec ${taskId}\n\n## Frozen Files\n- \`src/frozen.js\`\n`, 'utf8');
  fs.writeFileSync(handoffPath, `# Handoff ${taskId}\nImplement src/work.js.\n`, 'utf8');

  const setScenario = (steps) => {
    fs.writeFileSync(scenarioFile, JSON.stringify(steps, null, 2), 'utf8');
    fs.writeFileSync(callsFile, '[]', 'utf8');
  };
  const readCalls = () => JSON.parse(fs.readFileSync(callsFile, 'utf8'));
  const readState = () => JSON.parse(fs.readFileSync(path.join(taskDir, 'state.json'), 'utf8'));

  return { repoDir, taskDir, handoffPath, env, setScenario, readCalls, readState };
}

function jsonlText(sessionId, text) {
  return JSON.stringify({ type: 'text', sessionID: sessionId, part: { text } }) + '\n';
}

function jsonlError(sessionId, error) {
  return JSON.stringify({ type: 'error', sessionID: sessionId, error }) + '\n';
}

const tmpRoot = makeTempDir('opencode-duo-failover-');
try {
  const mockBin = createMockBin(tmpRoot);

  // Test 1: Primary happy path
  {
    const t = setupTask(tmpRoot, mockBin, 'T1-HAPPY');
    t.setScenario([{ exitCode: 0, stdout: jsonlText('ses_t1', 'Done cleanly.') }]);
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'T1-HAPPY', '--prompt-file', t.handoffPath, '--mode', 'new', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0);
    assert.equal(res.json.used_fallback, false);
    assert.equal(res.json.failover_state, 'PRIMARY_ACTIVE');
    assert.equal(res.json.model, PRIMARY);
    assert.equal(t.readCalls().length, 1);
    assert.equal(fs.existsSync(path.join(t.taskDir, 'iter-01', 'recovery.md')), false);
    console.log('PASS T1: Primary happy path');
  }

  // Test 2: Exit 0 prose mentioning HTTP 500 / 404 / timeout -> NO failover
  {
    const t = setupTask(tmpRoot, mockBin, 'T2-NO-FP');
    t.setScenario([{
      exitCode: 0,
      stdout: jsonlText('ses_t2', 'Handled HTTP 500, 404 Not Found, and timeout edge cases in unit tests.'),
    }]);
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'T2-NO-FP', '--prompt-file', t.handoffPath, '--mode', 'new', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0);
    assert.equal(res.json.used_fallback, false);
    assert.equal(res.json.failover_state, 'PRIMARY_ACTIVE');
    assert.equal(t.readCalls().length, 1);
    console.log('PASS T2: Exit 0 prose does not trigger false-positive failover');
  }

  // Test 3: HTTP 429 rate limit -> 1 retry -> DeepSeek succeeds
  {
    const t = setupTask(tmpRoot, mockBin, 'T3-429-RETRY');
    t.setScenario([
      { exitCode: 1, stderr: 'FreeUsageLimitError: HTTP 429 Too Many Requests', stdout: jsonlError('ses_t3', 'HTTP 429 rate limit') },
      { exitCode: 0, stdout: jsonlText('ses_t3', 'Retry succeeded on DeepSeek.') },
    ]);
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'T3-429-RETRY', '--prompt-file', t.handoffPath, '--mode', 'new', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0);
    assert.equal(res.json.used_fallback, false);
    assert.equal(res.json.retry_count, 1);
    assert.equal(res.json.failover_state, 'PRIMARY_ACTIVE');
    assert.equal(t.readCalls().length, 2);
    assert.equal(t.readCalls()[0].model, PRIMARY);
    assert.equal(t.readCalls()[1].model, PRIMARY);
    console.log('PASS T3: HTTP 429 retries once and recovers on DeepSeek');
  }

  // Test 4: HTTP 503 -> 1 retry fails (with edited file) -> checkpoint recovery.md -> MiMo succeeds
  {
    const t = setupTask(tmpRoot, mockBin, 'T4-503-FAILOVER');
    t.setScenario([
      { exitCode: 1, editFile: 'src/work.js', editContent: 'export const work = () => 42;\n', stderr: 'HTTP 503 Service Unavailable', stdout: jsonlError('ses_t4', 'HTTP 503 Service Unavailable') },
      { exitCode: 1, stderr: 'HTTP 503 Service Unavailable', stdout: jsonlError('ses_t4', 'HTTP 503 Service Unavailable') },
      { exitCode: 0, stdout: jsonlText('ses_t4', 'Resumed on MiMo and finished.') },
    ]);
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'T4-503-FAILOVER', '--prompt-file', t.handoffPath, '--mode', 'new', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0);
    assert.equal(res.json.used_fallback, true);
    assert.equal(res.json.model, FALLBACK);
    assert.equal(res.json.retry_count, 1);
    assert.equal(res.json.failover_state, 'RECOVERY_COMPLETE');
    const calls = t.readCalls();
    assert.equal(calls.length, 3);
    assert.equal(calls[2].model, FALLBACK);
    assert.equal(calls[2].session, 'ses_t4');
    const state = t.readState();
    assert.equal(state.model, PRIMARY, 'Primary default model must NOT be overwritten');
    assert.equal(state.failover.failover_count, 1);
    const recoveryText = fs.readFileSync(path.join(t.taskDir, 'iter-01', 'recovery.md'), 'utf8');
    assert.ok(recoveryText.includes('src/work.js'), 'recovery.md must list edited file');
    const switchLog = fs.readFileSync(path.join(t.taskDir, 'model-switch.log'), 'utf8');
    assert.ok(switchLog.includes('PRIMARY_RETRY') && switchLog.includes('RECOVERY_COMPLETE'));
    console.log('PASS T4: HTTP 503 retries once, saves recovery.md, and completes on MiMo');
  }

  // Test 5: Full TIMEOUT -> 0 retries -> immediate checkpoint + MiMo succeeds
  {
    const t = setupTask(tmpRoot, mockBin, 'T5-TIMEOUT-DIRECT');
    t.setScenario([
      { exitCode: 0, sleepMs: 3000, stdout: jsonlText('ses_t5', 'Still working...') },
      { exitCode: 0, stdout: jsonlText('ses_t5_fb', 'Completed after timeout failover.') },
    ]);
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'T5-TIMEOUT-DIRECT', '--prompt-file', t.handoffPath, '--mode', 'new', '--timeout-sec', '1', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0);
    assert.equal(res.json.used_fallback, true);
    assert.equal(res.json.retry_count, 0, 'TIMEOUT must NOT retry primary');
    assert.equal(res.json.failover_category, 'TIMEOUT');
    assert.equal(res.json.failover_state, 'RECOVERY_COMPLETE');
    assert.equal(t.readCalls().length, 2);
    assert.equal(t.readCalls()[0].model, PRIMARY);
    assert.equal(t.readCalls()[1].model, FALLBACK);
    console.log('PASS T5: Full TIMEOUT skips retry and immediately fails over to MiMo');
  }

  // Test 6: Next iteration after failover starts with DeepSeek again
  {
    const t = setupTask(tmpRoot, mockBin, 'T6-RECOVER-PRIMARY');
    t.setScenario([
      { exitCode: 1, stderr: 'HTTP 404 model not found', stdout: jsonlError('ses_t6', 'model not found') },
      { exitCode: 0, stdout: jsonlText('ses_t6_fb', 'MiMo finished iter-01.') },
    ]);
    const r1 = runRunner(['run', '--cwd', t.repoDir, '--task', 'T6-RECOVER-PRIMARY', '--prompt-file', t.handoffPath, '--mode', 'new', '--retry-delay-ms', '10'], t.env);
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.json.used_fallback, true);

    const h2 = path.join(t.taskDir, 'iter-02', 'handoff.md');
    fs.mkdirSync(path.dirname(h2), { recursive: true });
    fs.writeFileSync(h2, '# Handoff iter-02\n', 'utf8');
    t.setScenario([{ exitCode: 0, stdout: jsonlText('ses_t6_p2', 'DeepSeek recovered for iter-02.') }]);
    const r2 = runRunner(['run', '--cwd', t.repoDir, '--task', 'T6-RECOVER-PRIMARY', '--prompt-file', h2, '--mode', 'new', '--retry-delay-ms', '10'], t.env);
    assert.equal(r2.exitCode, 0);
    assert.equal(r2.json.used_fallback, false);
    assert.equal(r2.json.model, PRIMARY);
    assert.equal(r2.json.failover_state, 'PRIMARY_ACTIVE');
    assert.equal(t.readCalls()[0].model, PRIMARY);
    console.log('PASS T6: Subsequent iteration starts with DeepSeek again');
  }

  // Test 7: Frozen file violation before HTTP 503 -> exit 3, MiMo NEVER invoked
  {
    const t = setupTask(tmpRoot, mockBin, 'T7-FROZEN-GUARD');
    t.setScenario([
      { exitCode: 1, editFile: 'src/frozen.js', editContent: 'export const FROZEN = 999;\n', stderr: 'HTTP 503 Service Unavailable' },
      { exitCode: 0, stdout: jsonlText('ses_t7_fb', 'Should never run.') },
    ]);
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'T7-FROZEN-GUARD', '--prompt-file', t.handoffPath, '--mode', 'new', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 3);
    assert.equal(res.json.status, 'SCOPE_VIOLATION');
    assert.equal(t.readCalls().length, 1, 'MiMo must NEVER run after frozen violation');
    console.log('PASS T7: Frozen violation blocks failover immediately (exit 3)');
  }

  // Test 8: Both DeepSeek and MiMo fail -> STOP_ESCALATION (exit 43)
  {
    const t = setupTask(tmpRoot, mockBin, 'T8-BOTH-FAIL');
    t.setScenario([
      { exitCode: 1, stderr: 'HTTP 503 Service Unavailable', stdout: jsonlError('ses_t8', 'HTTP 503') },
      { exitCode: 1, stderr: 'HTTP 503 Service Unavailable', stdout: jsonlError('ses_t8', 'HTTP 503') },
      { exitCode: 1, stderr: 'HTTP 502 Bad Gateway', stdout: jsonlError('ses_t8', 'HTTP 502') },
    ]);
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'T8-BOTH-FAIL', '--prompt-file', t.handoffPath, '--mode', 'new', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 43);
    assert.equal(res.json.status, 'STOP_ESCALATION');
    assert.equal(res.json.failover_state, 'STOP_ESCALATION');
    const state = t.readState();
    assert.equal(state.failover.state, 'STOP_ESCALATION');
    assert.equal(state.failover.primary_status, 'FAILED');
    assert.equal(state.failover.fallback_status, 'FAILED');
    const switchLog = fs.readFileSync(path.join(t.taskDir, 'model-switch.log'), 'utf8');
    assert.ok(switchLog.includes('STOP_ESCALATION'));
    console.log('PASS T8: Both models failing produces STOP_ESCALATION (exit 43)');
  }

  // Test 9: MiMo rejects cross-model --session -> clean retry without --session
  {
    const t = setupTask(tmpRoot, mockBin, 'T9-SESSION-MISMATCH');
    t.setScenario([
      { exitCode: 1, stderr: 'HTTP 401 unauthorized api key', stdout: jsonlError('ses_t9_p', 'HTTP 401') },
      { exitCode: 1, stderr: 'Error: incompatible session for selected model', stdout: jsonlError('ses_t9_p', 'incompatible session') },
      { exitCode: 0, stdout: jsonlText('ses_t9_fresh', 'MiMo recovered cleanly without session.') },
    ]);
    const res = runRunner(['run', '--cwd', t.repoDir, '--task', 'T9-SESSION-MISMATCH', '--prompt-file', t.handoffPath, '--mode', 'new', '--retry-delay-ms', '10'], t.env);
    assert.equal(res.exitCode, 0);
    assert.equal(res.json.used_fallback, true);
    assert.equal(res.json.failover_state, 'RECOVERY_COMPLETE');
    const calls = t.readCalls();
    assert.equal(calls.length, 3);
    assert.equal(calls[1].model, FALLBACK);
    assert.equal(calls[1].session, 'ses_t9_p');
    assert.equal(calls[2].model, FALLBACK);
    assert.equal(calls[2].session, null);
    console.log('PASS T9: MiMo falls back cleanly without --session when session is incompatible');
  }

  // Test 10: Secret redaction in operational error summaries
  {
    const leaked = 'HTTP 401 unauthorized: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret123 sk-1234567890abcdef api_key=supersecret999';
    const clean = redactSecrets(leaked);
    assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9.secret123'));
    assert.ok(!clean.includes('sk-1234567890abcdef'));
    assert.ok(!clean.includes('supersecret999'));
    assert.ok(clean.includes('<REDACTED>'));
    const cls = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: leaked, parsedErrors: [] });
    assert.equal(cls.category, 'AUTH_ERROR');
    assert.ok(!cls.reason.includes('sk-1234567890abcdef'));
    assert.ok(!cls.reason.includes('supersecret999'));
    console.log('PASS T10: Secrets redacted from operational failure reasons');
  }

  // Test 11: Test-runner output containing "unauthorized"/"forbidden" must NOT trigger AUTH_ERROR failover
  {
    const testLog = 'FAIL tests/auth.test.js\n  AssertionError: expected 401 unauthorized but got 200\n  expect(res.body).toContain("forbidden")\n';
    const cls = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: testLog, parsedErrors: [] });
    assert.equal(cls.operational, false);
    assert.equal(cls.category, 'NON_OPERATIONAL');
    const realAuth = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'provider error: HTTP 401 Unauthorized', parsedErrors: [] });
    assert.equal(realAuth.operational, true);
    assert.equal(realAuth.category, 'AUTH_ERROR');
    console.log('PASS T11: Test-runner auth words do not trigger false-positive AUTH_ERROR failover');
  }

  // Test 12: extractUsageCostUsd parses numeric CLI cost fields cleanly
  {
    const sample = [
      'non-json banner line',
      JSON.stringify({ type: 'step', usage: { cost: 0.0125 } }),
      JSON.stringify({ type: 'done', cost_usd: 0.0075 }),
      JSON.stringify({ type: 'part', part: { cost: 0.005 } }),
      JSON.stringify({ type: 'text', text: 'cost: 999' }),
    ].join('\n');
    const u = extractUsageCostUsd(sample);
    assert.equal(u.hasUsageCost, true);
    assert.equal(u.costUsd, 0.025);
    const none = extractUsageCostUsd(JSON.stringify({ type: 'text', text: 'hello' }));
    assert.equal(none.hasUsageCost, false);
    assert.equal(none.costUsd, 0);
    console.log('PASS T12: extractUsageCostUsd parses JSONL cost fields accurately');
  }

  // Test 13: F-08 redactSecrets covers JSON, JSON-escaped, prefixed env vars, PEM, JWT, provider keys, Basic, URL creds
  {
    const pemSample = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----';
    const jwtSample = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sigValueXYZ123';
    const cases = [
      ['JSON api_key', '{"api_key": "jsonsecret12345"}', 'jsonsecret12345'],
      ['JSON-escaped api_key', '{\\"api_key\\":\\"escsecret12345\\"}', 'escsecret12345'],
      ['Prefixed DB_PASSWORD', 'DB_PASSWORD=superDbPass99999', 'superDbPass99999'],
      ['Prefixed OPENAI_API_KEY', 'OPENAI_API_KEY=sk-proj-fakeSecret123456789', 'fakeSecret123456789'],
      ['PEM private key', pemSample, 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw'],
      ['JWT', `token ${jwtSample}`, 'sigValueXYZ123'],
      ['Google AIza key', 'key=AIzaSyFakeKeyValue1234567890', 'AIzaSyFakeKeyValue1234567890'],
      ['GitHub ghp_ token', 'GH=ghp_1234567890abcdefghijklmnop', 'ghp_1234567890abcdefghijklmnop'],
      ['AWS AKIA key', 'aws=AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
      ['Basic auth header', 'Authorization: Basic dXNlcjpwYXNzMTIzNDU=', 'dXNlcjpwYXNzMTIzNDU='],
      ['URL credentials', 'https://alice:urlSecretPass@api.example.com/v1', 'urlSecretPass'],
    ];
    for (const [label, raw, secret] of cases) {
      const redacted = redactSecrets(raw);
      assert.ok(!redacted.includes(secret), `${label} leaked secret in: ${redacted}`);
      assert.ok(redacted.includes('<REDACTED'), `${label} missing redaction marker in: ${redacted}`);
    }
    console.log('PASS T13: F-08 redactSecrets redacts JSON, escaped JSON, prefixed env vars, PEM, JWT, provider tokens, Basic, and URL creds');
  }

  // Test 14: F-32 classifyAttemptFailure handles JSON status, HTTP/2, HTTP/1.1, 529, 413, Incorrect API key, ENOENT rate_limit, 404+global auth, test line symbol
  {
    const cJson429 = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: '{"status": 429, "error": "quota"}', parsedErrors: [] });
    assert.equal(cJson429.operational, true);
    assert.equal(cJson429.category, 'RATE_LIMIT');

    const cH2 = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'HTTP/2 429 Too Many Requests', parsedErrors: [] });
    assert.equal(cH2.category, 'RATE_LIMIT');

    const cH11 = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'HTTP/1.1 503 Service Unavailable', parsedErrors: [] });
    assert.equal(cH11.category, 'SERVER_ERROR');

    const c529 = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'HTTP/1.1 529 Overloaded', parsedErrors: [] });
    assert.equal(c529.category, 'SERVER_ERROR');

    const c413 = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'HTTP/1.1 413 Payload Too Large', parsedErrors: [] });
    assert.equal(c413.category, 'CONTEXT_OVERFLOW');

    const cKey = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: 'Incorrect API key provided: sk-test1234567890', parsedErrors: [] });
    assert.equal(cKey.category, 'AUTH_ERROR');
    assert.ok(!cKey.reason.includes('sk-test1234567890'));

    const cEnoent = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: "ENOENT: no such file or directory, open 'src/rate_limit.ts'", parsedErrors: [] });
    assert.equal(cEnoent.operational, false, 'ENOENT on rate_limit.ts must NOT be classified as RATE_LIMIT');
    assert.equal(cEnoent.category, 'LOCAL_ENV_ERROR');

    const cGlobalOver404 = classifyAttemptFailure({
      status: 1,
      timedOut: false,
      stdout: '',
      stderr: 'HTTP 404 model not found\nGlobal authentication failed: opencode login required',
      parsedErrors: [],
    });
    assert.equal(cGlobalOver404.category, 'GLOBAL_AUTH_ERROR');
    assert.equal(cGlobalOver404.globalAuthFailure, true);

    const cTestSymbol = classifyAttemptFailure({ status: 1, timedOut: false, stdout: '', stderr: '✗ provider unauthorized', parsedErrors: [] });
    assert.equal(cTestSymbol.operational, false, 'Test-runner ✗ line must be stripped before auth check');
    assert.equal(cTestSymbol.category, 'NON_OPERATIONAL');
    console.log('PASS T14: F-32 classifyAttemptFailure handles JSON/HTTP2/529/413/Incorrect API key/ENOENT/global-auth/✗ lines');
  }

  // Test 15: extractRetryAfterMs handles milliseconds and minutes accurately
  {
    const msVal = extractRetryAfterMs('Retry-After: 200 milliseconds');
    assert.equal(msVal, 500, `Expected 200ms clamped to 500ms min, got ${msVal}`);
    const minClamped = extractRetryAfterMs('Retry-After: 2 minutes');
    assert.equal(minClamped, 15000, `Expected 2m clamped to default 15000ms cap, got ${minClamped}`);
    const minFull = extractRetryAfterMs('Retry-After: 2 minutes', 3000, 180000);
    assert.equal(minFull, 120000, `Expected 2m = 120000ms with high cap, got ${minFull}`);
    console.log('PASS T15: extractRetryAfterMs parses milliseconds and minutes without unit bugs');
  }

  // Test 16: extractUsageCostUsd supports cost: 0 and avoids double-counting part.cost + usage.cost
  {
    const zeroCost = extractUsageCostUsd(JSON.stringify({ type: 'done', usage: { cost: 0 } }));
    assert.equal(zeroCost.hasUsageCost, true);
    assert.equal(zeroCost.costUsd, 0);

    const singleEventBoth = extractUsageCostUsd(JSON.stringify({
      type: 'step_finish',
      usage: { cost: 0.01 },
      part: { cost: 0.01 },
    }));
    assert.equal(singleEventBoth.hasUsageCost, true);
    assert.equal(singleEventBoth.costUsd, 0.01, 'Must NOT double-count usage.cost + part.cost on the same event');
    console.log('PASS T16: extractUsageCostUsd handles cost: 0 and avoids double-counting');
  }

  // Test 17: status === 0 with recovered non-fatal { error } does not fail; unrecovered { error } still fails
  {
    const recoveredStdout = [
      jsonlError('ses_t17', 'HTTP 503 transient'),
      jsonlText('ses_t17', 'Recovered and completed successfully.'),
    ].join('');
    const cRec = classifyAttemptFailure({
      status: 0,
      timedOut: false,
      stdout: recoveredStdout,
      stderr: '',
      parsedErrors: ['HTTP 503 transient'],
    });
    assert.equal(cRec.failed, false);
    assert.equal(cRec.category, 'NONE');
    assert.ok(cRec.warning && cRec.warning.includes('Recovered'));

    const cUnrec = classifyAttemptFailure({
      status: 0,
      timedOut: false,
      stdout: jsonlError('ses_t17_u', 'HTTP 503 fatal'),
      stderr: '',
      parsedErrors: ['HTTP 503 fatal'],
      hasChanges: false,
      hasEdits: false,
    });
    assert.equal(cUnrec.failed, true);
    assert.equal(cUnrec.operational, true);
    assert.equal(cUnrec.category, 'SERVER_ERROR');
    console.log('PASS T17: status === 0 recovered { error } passes while unrecovered { error } fails');
  }

  // Test 18 (v3.6.0 T5): extractRetryAfterMs/extractRawRetryAfterMs parse JSON retryAfterMs & FreeUsageLimitError > 60s fails fast
  {
    const payload = '{"type":"error","error":{"type":"provider.free-limit","message":"Free usage limit reached.","status":429,"response":{"body":"{\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"FreeUsageLimitError\\"}}"},"retryAfterMs":4102000}}';
    assert.equal(extractRawRetryAfterMs(payload), 4102000, 'extractRawRetryAfterMs must parse camelCase retryAfterMs without 15s clamp');
    assert.equal(extractRetryAfterMs(payload), 15000, 'extractRetryAfterMs clamps camelCase retryAfterMs to default 15s cap');
    assert.equal(extractRetryAfterMs(payload, 3000, 5_000_000), 4102000, 'extractRetryAfterMs returns full ms with raised cap');

    const clsFast = classifyAttemptFailure({
      status: 1,
      timedOut: false,
      stdout: payload,
      stderr: '',
      parsedErrors: [payload],
    });
    assert.equal(clsFast.failed, true);
    assert.equal(clsFast.operational, true);
    assert.equal(clsFast.category, 'FREE_QUOTA_EXHAUSTED');
    assert.equal(clsFast.freeQuotaExhausted, true);
    assert.equal(clsFast.maxRetries, 0, 'Free quota exhaustion > 60s must perform 0 retries');
    assert.equal(clsFast.rawRetryAfterMs, 4102000);
    assert.ok(clsFast.resetAt && Number.isFinite(Date.parse(clsFast.resetAt)));

    // Legacy single-lane runner also stops immediately with exit 43 and 0 retries
    const t = setupTask(tmpRoot, mockBin, 'T18-FREE-QUOTA-FAST');
    t.setScenario([
      { exitCode: 1, stderr: '', stdout: payload + '\n' },
      { exitCode: 0, stdout: jsonlText('ses_never', 'must never be called') },
    ]);
    const r = runRunner(['run', '--cwd', t.repoDir, '--task', 'T18-FREE-QUOTA-FAST', '--prompt-file', t.handoffPath, '--mode', 'new', '--retry-delay-ms', '10'], t.env);
    assert.equal(r.exitCode, 43, JSON.stringify(r.json));
    assert.equal(r.json.status, 'STOP_ESCALATION');
    assert.equal(r.json.failover_category, 'FREE_QUOTA_EXHAUSTED');
    assert.equal(t.readCalls().length, 1, 'Must NOT retry or switch model on shared FreeUsageLimitError > 60s');
    console.log('PASS T18: camelCase retryAfterMs parsed & FreeUsageLimitError > 60s fails fast (0 retries, exit 43)');
  }

  console.log('\nPASS: All 18 failover controller tests succeeded.');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
