#!/usr/bin/env node
/**
 * test_live_cli.mjs — Opt-in live smoke test against the real installed OpenCode CLI binary.
 * Verifies `--version`, `models`, and (with `--run-prompt`) real `--standalone --format json --auto`
 * compatibility with `extractExecProgress` and `extractUsageCostUsd`.
 * Not run during automated mock suites (`test_swarm.mjs`).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractExecProgress, extractUsageCostUsd } from './failover_controller.mjs';

function resolveCli() {
  if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) return process.env.OPENCODE_BIN;
  if (process.platform === 'win32') {
    const desktop = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'ai.opencode.desktop', 'opencode-cli.exe');
    if (fs.existsSync(desktop)) return desktop;
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['opencode-cli'], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim().split(/\r?\n/)[0];
  return 'opencode';
}

const cli = resolveCli();
const runPrompt = process.argv.includes('--run-prompt');
const modelFlagIdx = process.argv.indexOf('--model');
const model = modelFlagIdx >= 0 && process.argv[modelFlagIdx + 1]
  ? process.argv[modelFlagIdx + 1]
  : 'opencode/deepseek-v4.1-flash-free';

console.log(`Testing live OpenCode CLI: ${cli}`);

const ver = spawnSync(cli, ['--version'], { encoding: 'utf8', timeout: 15000 });
assert.equal(ver.status, 0, `--version failed: ${ver.stderr || ver.stdout}`);
console.log(`PASS --version: ${ver.stdout.trim()}`);

const models = spawnSync(cli, ['models'], { encoding: 'utf8', timeout: 25000 });
assert.equal(models.status, 0, `models failed: ${models.stderr || models.stdout}`);
const modelList = models.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
assert.ok(modelList.length > 0, 'Expected at least 1 model from `opencode models`');
console.log(`PASS models: ${modelList.length} listed (primary present=${modelList.includes(model)})`);

if (runPrompt) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-live-cli-'));
  try {
    const promptFile = path.join(tmpDir, 'smoke.md');
    fs.writeFileSync(promptFile, 'Reply with the single word OK. Do not create or edit files.\n', 'utf8');
    const res = spawnSync(
      cli,
      ['run', '--standalone', '--format', 'json', '--auto', '--model', model, '--file', promptFile, 'Reply with OK.'],
      { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }
    );
    assert.equal(res.status, 0, `live run failed (${res.status}): ${res.stderr.slice(0, 400)}`);
    const parsed = extractExecProgress(res.stdout);
    const usage = extractUsageCostUsd(res.stdout);
    console.log(`PASS --run-prompt: session=${parsed.sessionId || 'none'} tools=${parsed.recentTools.length} hasUsageCost=${usage.hasUsageCost} costUsd=${usage.costUsd}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
} else {
  console.log('SKIP --run-prompt (pass --run-prompt to exercise a real LLM call).');
}
