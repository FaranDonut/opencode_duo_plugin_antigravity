#!/usr/bin/env node
/**
 * opencode_runner.mjs — Zero-dependency orchestrator helper for the opencode-duo plugin.
 * Manages .duo-loop/<TASK-ID>/state.json and executes `opencode run` cleanly on Windows/POSIX.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_PRIMARY_MODEL,
  DEFAULT_FALLBACK_MODEL,
  FAILOVER_STATES,
  appendModelSwitchLog,
  buildRecoveryMarkdown,
  classifyAttemptFailure,
  createInitialFailoverState,
  extractExecProgress,
  extractRetryAfterMs,
  extractUsageCostUsd,
  isSessionResumeError,
  redactSecrets,
} from './failover_controller.mjs';
import {
  DEFAULT_AGENT_PRIMARIES,
  initModelRegistry,
  resetModelsForNewIteration,
  resolveAvailableModels,
} from './fallback_queue.mjs';
import {
  auditWorktreeChanges,
  computeOwnershipDigest,
  evaluateSwarmWorkload,
  validateFrozenFiles,
  validateOwnershipManifest,
} from './ownership_guard.mjs';
import {
  createInitialAgentState,
  runSwarmIteration,
} from './swarm_coordinator.mjs';
import { cleanupTaskWorktrees } from './worktree_manager.mjs';
import {
  checkFrozenViolations,
  evaluatePlanQuality,
  parseFindingsMarkdownWithMeta,
  validateFindingEvidence,
} from './audit_validator.mjs';
import {
  acquireAtomicLock,
  buildCmdShimLine,
  pad2,
  readJson,
  runGit,
  sleep,
  writeJsonAtomic,
} from './utils.mjs';
import { checkOllamaStatus, enrichTaskContext, unloadOllamaModel } from '../../../context-enricher/server.mjs';

const VERSION = '3.6.0';
const DEFAULT_MAX_REWORK = 3;
const DEFAULT_MAX_REPLAN = 3;
const DEFAULT_MAX_SWARM_RUNS = 7;
const DEFAULT_MAX_REPAIR_PER_BATCH = 3;
const DEFAULT_MAX_MODEL_SWITCH_PER_BATCH = 3;
const DEFAULT_MAX_AUDIT_ROUNDS = 2;
const DEFAULT_TIMEOUT_SEC = 360;
const DEFAULT_STALL_TIMEOUT_SEC = 150;
const DEFAULT_PRIMARY_COOLDOWN_SEC = 600;
const DEFAULT_RETRY_DELAY_MS = 3000;
const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;
const IS_WIN = process.platform === 'win32';
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLOSED_FINDING_STATUSES = new Set([
  'RESOLVED', 'FIXED', 'CLOSED', 'VERIFIED', 'WONTFIX', 'WONT_FIX', 'DISMISSED', 'FALSE_POSITIVE', 'DUPLICATE',
]);
const HARD_BLOCKING_STATUSES = new Set(['BLOCKING', 'HIGH', 'BLOCKER', 'P0']);

class CliExit extends Error {
  constructor(exitCode, payload) {
    super(payload?.error || `CLI exit ${exitCode}`);
    this.name = 'CliExit';
    this.exitCode = exitCode;
    this.payload = payload;
  }
}

function auditErrorOf(audit) {
  if (!audit) return 'auditWorktreeChanges returned no result';
  if (audit.ok === false || audit.audit_error || audit.error) {
    return audit.audit_error || audit.error || (Array.isArray(audit.errors) && audit.errors.length > 0 ? audit.errors.join('; ') : 'Unknown audit error');
  }
  return null;
}

function checkFrozenSafe(cwd, foundationCommit, frozenFiles) {
  try {
    return { ok: true, violations: checkFrozenViolations(cwd, foundationCommit, frozenFiles) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), code: err?.code || 'AUDIT_ERROR' };
  }
}

function addBypassedGuards(state, flags = []) {
  const clean = flags.filter(Boolean);
  if (clean.length === 0) return;
  state.bypassed_guards = Array.from(new Set([...(state.bypassed_guards || []), ...clean]));
}

function isNonExhaustedCrashStatus(status) {
  return new Set([
    'SWARM_RUNNING', 'RUNNING', 'RETRYING', 'REPAIRING', 'FALLBACK_ACTIVE',
    'INTEGRATING', 'TIMEOUT', 'STALL_TIMEOUT', 'EXEC_ERROR', 'INTEGRATION_ERROR',
  ]).has(status);
}

function normalizeFallbackModel(raw, noFallbackFlag, defaultValue) {
  if (noFallbackFlag) return null;
  if (raw === undefined) return defaultValue;
  const val = String(raw || '').trim();
  if (!val || /^(none|false|off|disabled)$/i.test(val)) return null;
  return val;
}

function parseArgs(argv) {
  const [cmd = 'help', ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        opts[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
        continue;
      }
      const key = token.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith('--')) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i += 1;
      }
    }
  }
  return { cmd, opts };
}

function fail(message, code = 1, extra = {}) {
  throw new CliExit(code, { ok: false, error: redactSecrets(String(message ?? '')), ...extra });
}

function out(payload, code = 0) {
  throw new CliExit(code, { ok: true, ...payload });
}

function validateTaskId(taskId) {
  if (
    !taskId ||
    typeof taskId !== 'string' ||
    taskId === '.' ||
    taskId === '..' ||
    taskId.startsWith('.') ||
    taskId.endsWith('.') ||
    taskId.includes('..') ||
    !/^[A-Za-z0-9._-]+$/.test(taskId)
  ) {
    fail(`Invalid --task <TASK-ID>: "${taskId ?? ''}". Use only letters, numbers, '.', '_', or '-' (no '.', '..', leading/trailing '.', or '..' substrings).`, 1);
  }
  return taskId;
}

function taskDirOf(cwd, taskId) {
  return path.join(path.resolve(cwd), '.duo-loop', taskId);
}

function statePathOf(cwd, taskId) {
  return path.join(taskDirOf(cwd, taskId), 'state.json');
}

function acquireLock(cwd, taskId, owner) {
  const lockPath = path.join(taskDirOf(cwd, taskId), '.lock');
  const res = acquireAtomicLock(
    lockPath,
    { pid: process.pid, owner, started_at: new Date().toISOString() },
    { staleGraceMs: 5000, maxWaitMs: 0, pollMs: 40 }
  );
  if (!res.acquired) {
    const existing = res.holder;
    if (res.error) {
      fail(`Failed to acquire lock for ${taskId}: ${res.error}`, 5, { status: 'LOCKED', lock: existing });
    }
    fail(
      `Single-writer lock active for ${taskId} (held by PID ${existing?.pid ?? 'unknown'}, owner=${existing?.owner ?? 'unknown'}). Do not run concurrent writers.`,
      5,
      { status: 'LOCKED', lock: existing }
    );
  }
  return res.release;
}

function assertBranchMatch(cwd, state) {
  if (!state?.branch) return;
  const cur = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (cur.ok && cur.stdout !== state.branch) {
    fail(
      `Branch mismatch: expected '${state.branch}', current '${cur.stdout}'.`,
      4,
      { status: 'BRANCH_MISMATCH', expected_branch: state.branch, current_branch: cur.stdout }
    );
  }
}

function resolveBinary(name) {
  const cmd = IS_WIN ? 'where.exe' : 'which';
  const res = spawnSync(cmd, [name], { encoding: 'utf8', shell: false });
  if (res.status !== 0 || !res.stdout) return null;
  const lines = res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  if (IS_WIN) {
    const exe = lines.find((l) => l.toLowerCase().endsWith('.exe'));
    if (exe) return exe;
    const cmdShim = lines.find((l) => /\.(cmd|bat)$/i.test(l));
    if (cmdShim) return cmdShim;
  }
  return lines[0];
}

function compareVersionDesc(a, b) {
  const pa = String(a).replace(/^v/i, '').split(/[.-]/);
  const pb = String(b).replace(/^v/i, '').split(/[.-]/);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const sa = pa[i] ?? '0';
    const sb = pb[i] ?? '0';
    const na = /^\d+$/.test(sa) ? Number(sa) : NaN;
    const nb = /^\d+$/.test(sb) ? Number(sb) : NaN;
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return nb - na;
    } else {
      const cmp = sb.localeCompare(sa);
      if (cmp !== 0) return cmp;
    }
  }
  return String(b).localeCompare(String(a));
}

function makeBoundedCollector(limitBytes = MAX_CAPTURE_BYTES) {
  const decoder = new StringDecoder('utf8');
  let buf = '';
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      const isBuf = Buffer.isBuffer(chunk);
      const len = isBuf ? chunk.length : Buffer.byteLength(chunk, 'utf8');
      if (bytes + len <= limitBytes) {
        buf += isBuf ? decoder.write(chunk) : String(chunk);
        bytes += len;
      } else if (!truncated) {
        const remain = Math.max(0, limitBytes - bytes);
        if (remain > 0 && isBuf) buf += decoder.write(chunk.subarray(0, remain));
        else if (remain > 0) buf += String(chunk).slice(0, remain);
        truncated = true;
        bytes = limitBytes;
      }
    },
    finish() {
      const tail = decoder.end();
      if (!truncated && tail) buf += tail;
      if (truncated) buf += '\n...[OUTPUT_TRUNCATED]...\n';
      return buf;
    },
  };
}

function killProcessTreeAsync(pid) {
  if (!pid) return Promise.resolve();
  if (IS_WIN) {
    return new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    });
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  return Promise.resolve();
}

function resolveOcrBinary() {
  if (process.env.OCR_BIN !== undefined && String(process.env.OCR_BIN).trim() !== '') {
    const raw = String(process.env.OCR_BIN).trim();
    try {
      return fs.existsSync(raw) && fs.statSync(raw).isFile() ? raw : null;
    } catch {
      return null;
    }
  }
  return resolveBinary('ocr');
}

function resolveOpenCodeBinary() {
  if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) {
    return process.env.OPENCODE_BIN;
  }
  if (IS_WIN) {
    const desktopCli = path.join(
      process.env.LOCALAPPDATA || '',
      'Programs',
      'ai.opencode.desktop',
      'opencode-cli.exe'
    );
    if (fs.existsSync(desktopCli)) return desktopCli;
  }
  const cliInPath = resolveBinary('opencode-cli');
  if (cliInPath) return cliInPath;
  const opencodeInPath = resolveBinary('opencode');
  if (opencodeInPath) return opencodeInPath;
  if (IS_WIN) {
    const stagedRoot = path.join(process.env.APPDATA || '', 'rune-opencode.stable', 'cli');
    if (fs.existsSync(stagedRoot)) {
      const entries = fs.readdirSync(stagedRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort(compareVersionDesc);
      for (const name of entries) {
        const candidate = path.join(stagedRoot, name, 'opencode-cli.exe');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function spawnBinary(binPath, args, cwd, timeoutSec) {
  return new Promise((resolve) => {
    const isCmdShim = IS_WIN && /\.(cmd|bat)$/i.test(binPath);
    let child;
    try {
      if (isCmdShim) {
        const cmdLine = buildCmdShimLine(binPath, args);
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsVerbatimArguments: true,
          windowsHide: true,
          shell: false,
        });
      } else {
        child = spawn(binPath, args, {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: !IS_WIN,
          windowsHide: true,
          shell: false,
        });
      }
    } catch (err) {
      resolve({ status: -1, signal: null, stdout: '', stderr: err?.message || String(err), timedOut: false });
      return;
    }

    const outCol = makeBoundedCollector();
    const errCol = makeBoundedCollector();
    let timedOut = false;

    const timer = timeoutSec > 0
      ? setTimeout(() => {
          timedOut = true;
          void killProcessTreeAsync(child.pid);
        }, timeoutSec * 1000)
      : null;

    child.stdout.on('data', (chunk) => outCol.push(chunk));
    child.stderr.on('data', (chunk) => errCol.push(chunk));

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      const stderr = errCol.finish();
      resolve({ status: -1, signal: null, stdout: outCol.finish(), stderr: `${stderr}\n${err.message}`.trim(), timedOut });
    });

    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ status: code ?? -1, signal: signal ?? null, stdout: outCol.finish(), stderr: errCol.finish(), timedOut });
    });
  });
}

function spawnShellCommand(cmdStr, cwd, timeoutSec) {
  return new Promise((resolve) => {
    const shellBin = IS_WIN ? (process.env.ComSpec || 'cmd.exe') : 'sh';
    const shellArgs = IS_WIN ? ['/d', '/s', '/c', `"${cmdStr}"`] : ['-lc', cmdStr];
    const child = spawn(shellBin, shellArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsVerbatimArguments: IS_WIN,
      detached: !IS_WIN,
      windowsHide: true,
      shell: false,
    });

    const outCol = makeBoundedCollector();
    const errCol = makeBoundedCollector();
    let timedOut = false;

    const timer = timeoutSec > 0
      ? setTimeout(() => {
          timedOut = true;
          void killProcessTreeAsync(child.pid);
        }, timeoutSec * 1000)
      : null;

    child.stdout.on('data', (chunk) => outCol.push(chunk));
    child.stderr.on('data', (chunk) => errCol.push(chunk));

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      const stderr = errCol.finish();
      resolve({ status: -1, stdout: outCol.finish(), stderr: `${stderr}\n${err.message}`.trim(), timedOut });
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ status: code ?? -1, stdout: outCol.finish(), stderr: errCol.finish(), timedOut });
    });
  });
}

function detectRateLimit(stdout, stderr, parsedErrors) {
  const hay = `${stderr}\n${parsedErrors.join('\n')}\n${stdout.slice(-4000)}`;
  return /FreeUsageLimitError|rate[_\s-]?limit|quota exceeded|too many requests|\bHTTP\s*429\b|\bstatus[:\s]*429\b/i.test(hay);
}

function resolveAgyFastCli() {
  if (process.env.AGY_FAST_CLI && fs.existsSync(process.env.AGY_FAST_CLI)) {
    return process.env.AGY_FAST_CLI;
  }
  const onPath = resolveBinary('agy-fast-mcp');
  if (onPath) return onPath;
  const homeDir = process.env.USERPROFILE || process.env.HOME || '';
  if (homeDir) {
    const candidate = path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-fast', 'dist', 'mcp-server.mjs');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolvePakaiInfo(cwd) {
  const homeDir = process.env.USERPROFILE || process.env.HOME || '';
  const skillCandidate = homeDir
    ? path.join(homeDir, '.gemini', 'config', 'skills', 'pakai', 'SKILL.md')
    : null;
  const skillPath = skillCandidate && fs.existsSync(skillCandidate) ? skillCandidate : null;

  let indexPath = null;
  let indexSource = null;
  const envIndex = process.env.PAKAI_INDEX ? path.resolve(process.env.PAKAI_INDEX) : null;
  const workspaceIndex = cwd ? path.join(cwd, '.agents', 'library', 'INDEX.md') : null;
  const centralIndex = homeDir
    ? path.join(homeDir, '.gemini', 'antigravity', 'scratch', 'antigravity-unified-extensions', '.agents', 'library', 'INDEX.md')
    : null;

  if (envIndex && fs.existsSync(envIndex)) {
    indexPath = envIndex;
    indexSource = 'env';
  } else if (workspaceIndex && fs.existsSync(workspaceIndex)) {
    indexPath = workspaceIndex;
    indexSource = 'workspace';
  } else if (centralIndex && fs.existsSync(centralIndex)) {
    indexPath = centralIndex;
    indexSource = 'central';
  }

  return {
    available: Boolean(skillPath && indexPath),
    skill_path: skillPath || null,
    index_path: indexPath || null,
    index_source: indexSource,
    pack: 'sistem',
    decoupled: true,
    lazy_load: true,
  };
}

async function cmdDoctor(opts = {}) {
  const opencodePath = resolveOpenCodeBinary();
  const gitPath = resolveBinary('git');
  const nodeVersion = process.version;
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();

  let opencodeVersion = null;
  let matchingModels = [];
  let allModels = [];
  let modelsOk = false;
  let modelsError = null;
  let authOk = false;
  let authSummary = null;
  if (opencodePath) {
    const ver = await spawnBinary(opencodePath, ['--version'], cwd, 15);
    opencodeVersion = ver.status === 0 ? ver.stdout.trim() : `error(${ver.status}): ${ver.stderr.trim()}`;
    const models = await spawnBinary(opencodePath, ['models'], cwd, 20);
    modelsOk = models.status === 0;
    if (modelsOk) {
      allModels = models.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      matchingModels = allModels
        .filter((l) => /deepseek|mimo|hy4|big-pickle|flint|nemotron|muse|subq|iceman|tidepool|free/i.test(l))
        .slice(0, 30);
    } else {
      modelsError = (models.stderr || models.stdout || `exit ${models.status}`).trim().slice(0, 500);
    }
    const authRes = await spawnBinary(opencodePath, ['auth', 'list'], cwd, 10);
    authOk = authRes.status === 0;
    authSummary = authOk
      ? (authRes.stdout.trim().split(/\r?\n/).slice(0, 5).join(' | ') || 'ok (no credentials listed)')
      : (modelsOk ? 'models endpoint accessible' : 'unknown');
  }

  const gitCheck = gitPath ? runGit(cwd, ['rev-parse', '--is-inside-work-tree']) : { ok: false };
  const isGitRepo = Boolean(gitCheck.ok && gitCheck.stdout === 'true');
  const branchRes = isGitRepo ? runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) : { ok: false, stdout: null };
  const statusRes = isGitRepo ? runGit(cwd, ['status', '--short'], { trim: false }) : { ok: false, stdout: '' };

  let gitVersion = null;
  let gitOk = false;
  if (gitPath) {
    try {
      const gvRes = runGit(cwd, ['--version']);
      if (gvRes.ok && gvRes.stdout) {
        const gm = gvRes.stdout.match(/\b(\d+\.\d+(?:\.\d+)?)\b/);
        if (gm) {
          const parts = gm[1].split('.');
          gitVersion = parts.length === 2 ? `${gm[1]}.0` : gm[1];
          gitOk = compareVersionDesc(gitVersion, '2.41.0') <= 0;
        }
      }
    } catch {
      gitVersion = null;
      gitOk = false;
    }
  }

  const ocrPath = resolveOcrBinary();
  let ocrVersion = null;
  if (ocrPath) {
    try {
      const ocrVerRes = await spawnBinary(ocrPath, ['--version'], cwd, 10);
      if (!ocrVerRes.timedOut && ocrVerRes.status === 0 && ocrVerRes.stdout) {
        const firstLine = ocrVerRes.stdout.trim().split(/\r?\n/)[0]?.trim() || '';
        ocrVersion = firstLine || null;
      }
    } catch {
      ocrVersion = null;
    }
  }
  const ocrDelegateReady = Boolean(ocrPath && ocrVersion !== null && gitOk);
  const ocrNote = ocrDelegateReady
    ? null
    : !ocrPath
      ? 'Optional: install @alibaba-group/open-code-review (with Git >= 2.41) for Phase 3A delegation audit; no API key required.'
      : ocrVersion === null
        ? 'Optional: ocr binary found, but ocr --version failed; skipping Phase 3A delegation audit.'
        : `Optional: Git >= 2.41.0 required for ocr delegate-only mode (found ${gitVersion || 'unknown'}).`;
  const ocr = {
    ok: true,
    optional: true,
    available: Boolean(ocrPath),
    cli_path: ocrPath || null,
    version: ocrVersion,
    git_version: gitVersion,
    git_ok: gitOk,
    delegate_ready: ocrDelegateReady,
    mode: 'delegate-only',
    note: ocrNote,
  };

  const queueResolved = resolveAvailableModels(allModels, DEFAULT_AGENT_PRIMARIES);
  const primaryAvailable = queueResolved.primaries['agent-01'].available;
  const fallbackAvailable = queueResolved.primaries['agent-02'].available;
  const primariesReady = Boolean(modelsOk && queueResolved.distinct_primaries);
  const dualLaneReady = primariesReady;
  const agyFastPath = resolveAgyFastCli();
  const pakai = resolvePakaiInfo(cwd);
  const skipOllama = Boolean(opts['skip-ollama']);
  const ollama = skipOllama
    ? { ok: true, skipped: true, reachable: null, model: opts['ollama-model'] || process.env.OLLAMA_MODEL || 'qwen3:4b-instruct', model_available: null }
    : await checkOllamaStatus({
        host: opts['ollama-host'] || null,
        model: opts['ollama-model'] || null,
      });
  const mcpConfigPath = path.join(PLUGIN_ROOT, 'mcp_config.json');
  const monitorServerPath = path.join(PLUGIN_ROOT, 'monitor', 'server.mjs');
  const enricherServerPath = path.join(PLUGIN_ROOT, 'context-enricher', 'server.mjs');
  let mcpServers = {};
  try {
    mcpServers = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')).mcpServers || {};
  } catch {
    mcpServers = {};
  }
  const mcpMonitorOk = Boolean(mcpServers.monitor && fs.existsSync(monitorServerPath));
  const mcpEnricherOk = Boolean(mcpServers['context-enricher'] && fs.existsSync(enricherServerPath));
  const mcpOk = mcpMonitorOk && mcpEnricherOk;
  const ready = Boolean(opencodePath && gitPath && isGitRepo && modelsOk && dualLaneReady && mcpOk && ollama.ok);
  const payload = {
    ok: ready,
    version: VERSION,
    platform: process.platform,
    node: nodeVersion,
    git: gitPath || 'NOT_FOUND',
    git_repo: isGitRepo,
    branch: branchRes.ok ? branchRes.stdout : null,
    working_tree_clean: isGitRepo ? statusRes.stdout.trim().length === 0 : null,
    opencode: opencodePath || 'NOT_FOUND',
    opencode_version: opencodeVersion,
    auth_ok: authOk,
    models_ok: modelsOk,
    auth_summary: authSummary,
    agy_fast: {
      available: Boolean(agyFastPath),
      cli_path: agyFastPath || null,
      decoupled: true,
    },
    pakai,
    ocr,
    ollama,
    mcp: {
      ok: mcpOk,
      config_path: mcpConfigPath,
      monitor_registered: mcpMonitorOk,
      context_enricher_registered: mcpEnricherOk,
    },
    default_model: DEFAULT_PRIMARY_MODEL,
    default_fallback_model: DEFAULT_FALLBACK_MODEL,
    primary_available: primaryAvailable,
    fallback_available: fallbackAvailable,
    agent_01_primary_available: primaryAvailable,
    agent_02_primary_available: fallbackAvailable,
    primaries_ready: primariesReady,
    dual_lane_ready: dualLaneReady,
    usable_distinct_models: queueResolved.total_usable_distinct,
    fallback_queue_available_count: queueResolved.fallback_available_count,
    fallback_queue_unavailable_count: queueResolved.fallback_unavailable_count,
    shared_fallback_queue: queueResolved.queue,
    matching_models: matchingModels,
    ...(modelsError ? { models_error: modelsError } : {}),
    ready,
    ...(!ready ? { action: 'ASK_USER_RETRY_OR_CANCEL', options: ['retry', 'cancel'] } : {}),
    hint: ready
      ? `OpenCode Duo v${VERSION} ready (Git repo, OpenCode CLI, dual primary models, Ollama qwen3:4b-instruct, and MCP servers verified).`
      : !opencodePath
        ? 'Install OpenCode CLI and ensure `opencode` is in PATH, then re-run doctor.'
        : !gitPath
          ? 'Install Git and ensure `git` is in PATH, then re-run doctor.'
          : !isGitRepo
            ? `Directory is not a Git repository: ${cwd}. Initialize or pass --cwd <git-repo>.`
            : !modelsOk
              ? 'OpenCode CLI found, but `opencode models` failed. Check models_error (e.g. CLI/Desktop version mismatch).'
              : !dualLaneReady
                ? 'Both primary models (agent-01 & agent-02) must be available and distinct for dual-lane swarm. Refusing single-agent or substituted-primary fallback.'
                : !mcpOk
                  ? 'MCP servers missing or unregistered in mcp_config.json (need `monitor` and `context-enricher`).'
                  : (ollama.error || 'Install/start Ollama and pull `qwen3:4b-instruct`, then re-run doctor.'),
  };
  throw new CliExit(ready ? 0 : 127, payload);
}

function cleanTaskRuntimeArtifacts(taskDir) {
  if (!taskDir || !fs.existsSync(taskDir)) return;
  const rmSafe = (target) => {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup during overwrite
    }
  };
  for (const agentId of ['agent-01', 'agent-02']) {
    const agentDir = path.join(taskDir, agentId);
    if (!fs.existsSync(agentDir)) continue;
    rmSafe(path.join(agentDir, 'model-switch.log'));
    rmSafe(path.join(agentDir, 'state.json'));
    try {
      for (const entry of fs.readdirSync(agentDir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^iter-\d+$/i.test(entry.name)) {
          rmSafe(path.join(agentDir, entry.name));
        }
      }
    } catch { /* ignore */ }
  }
  const runnerDir = path.join(taskDir, 'runner');
  if (fs.existsSync(runnerDir)) {
    try {
      for (const entry of fs.readdirSync(runnerDir, { withFileTypes: true })) {
        if (/^peer-context-.*\.md$/i.test(entry.name) || entry.name === 'model-registry.json' || entry.name === 'model-registry.lock' || entry.name === 'integration.lock') {
          rmSafe(path.join(runnerDir, entry.name));
        }
      }
    } catch { /* ignore */ }
  }
  rmSafe(path.join(taskDir, 'integration'));
  rmSafe(path.join(taskDir, 'baseline-check.log'));
  rmSafe(path.join(taskDir, 'model-switch.log'));
  rmSafe(path.join(taskDir, 'state.json'));
  try {
    for (const entry of fs.readdirSync(taskDir, { withFileTypes: true })) {
      if (entry.isDirectory() && /^iter-\d+$/i.test(entry.name)) {
        rmSafe(path.join(taskDir, entry.name));
      }
    }
  } catch { /* ignore */ }
}

async function cmdInit(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const taskId = opts.task;
  if (!taskId) fail('Missing required flag --task <TASK-ID>');
  validateTaskId(taskId);

  const stateFile = statePathOf(cwd, taskId);
  if (fs.existsSync(stateFile) && !opts.overwrite) {
    fail(`Task already initialized: ${stateFile} (pass --overwrite to reset)`, 1);
  }

  const maxRework = opts['max-rework'] !== undefined ? Number(opts['max-rework']) : DEFAULT_MAX_REWORK;
  if (!Number.isInteger(maxRework) || maxRework < 1) {
    fail(`Invalid --max-rework value: "${opts['max-rework']}". Must be a positive integer (>= 1).`, 1);
  }
  const maxReplan = opts['max-replan'] !== undefined ? Number(opts['max-replan']) : DEFAULT_MAX_REPLAN;
  if (!Number.isInteger(maxReplan) || maxReplan < 1) {
    fail(`Invalid --max-replan value: "${opts['max-replan']}". Must be a positive integer (>= 1).`, 1);
  }
  const maxSwarmRuns = opts['max-swarm-runs'] !== undefined ? Number(opts['max-swarm-runs']) : DEFAULT_MAX_SWARM_RUNS;
  if (!Number.isInteger(maxSwarmRuns) || maxSwarmRuns < 1) {
    fail(`Invalid --max-swarm-runs value: "${opts['max-swarm-runs']}". Must be a positive integer (>= 1).`, 1);
  }
  const maxRepairPerBatch = opts['max-repair-per-batch'] !== undefined ? Number(opts['max-repair-per-batch']) : DEFAULT_MAX_REPAIR_PER_BATCH;
  if (!Number.isInteger(maxRepairPerBatch) || maxRepairPerBatch < 0) {
    fail(`Invalid --max-repair-per-batch value: "${opts['max-repair-per-batch']}". Must be a non-negative integer.`, 1);
  }
  const maxModelSwitchPerBatch = opts['max-model-switch-per-batch'] !== undefined ? Number(opts['max-model-switch-per-batch']) : DEFAULT_MAX_MODEL_SWITCH_PER_BATCH;
  if (!Number.isInteger(maxModelSwitchPerBatch) || maxModelSwitchPerBatch < 0) {
    fail(`Invalid --max-model-switch-per-batch value: "${opts['max-model-switch-per-batch']}". Must be a non-negative integer.`, 1);
  }
  const maxCostUsd = opts['max-cost-usd'] !== undefined ? Number(opts['max-cost-usd']) : null;
  if (maxCostUsd !== null && (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0)) {
    fail(`Invalid --max-cost-usd value: "${opts['max-cost-usd']}". Must be a positive number.`, 1);
  }

  const head = runGit(cwd, ['rev-parse', 'HEAD']);
  if (!head.ok && !opts['allow-no-commit']) {
    fail(
      `No git baseline commit found in ${cwd}. Commit your foundation baseline first (or pass --allow-no-commit to disable the Frozen Files guard).`,
      1
    );
  }
  const branch = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const tagName = opts.tag ? String(opts.tag) : null;

  const rawFrozenFiles = typeof opts['frozen-files'] === 'string' && opts['frozen-files'].trim()
    ? Array.from(new Set(opts['frozen-files'].split(',').map((s) => s.replace(/\\/g, '/').replace(/\/+/g, '/').trim()).filter(Boolean)))
    : [];
  const frozenVal = validateFrozenFiles(rawFrozenFiles);
  if (!frozenVal.ok) {
    fail(
      'Invalid --frozen-files: exact file paths only (wildcards and directories are forbidden).',
      1,
      { status: 'INVALID_FROZEN_FILES', errors: frozenVal.errors }
    );
  }
  const frozenFiles = frozenVal.normalized;

  const gitignorePath = path.join(cwd, '.gitignore');
  let gitignoreHasDuo = false;
  if (fs.existsSync(gitignorePath)) {
    const content = fs.readFileSync(gitignorePath, 'utf8');
    gitignoreHasDuo = /^\.?duo-loop\/?$/m.test(content);
  }

  const taskDir = taskDirOf(cwd, taskId);
  const ownershipArg = opts.ownership ? path.resolve(opts.ownership) : path.join(taskDir, 'ownership.json');
  const hasOwnership = Boolean(opts.ownership || fs.existsSync(ownershipArg));
  const primaryModel = opts.model || DEFAULT_PRIMARY_MODEL;
  const fallbackModel = normalizeFallbackModel(opts['fallback-model'], opts['no-fallback'], DEFAULT_FALLBACK_MODEL);

  let executionMode = 'legacy';
  let ownershipSha256 = null;
  let validatedOwnership = null;
  let modelRegistry = null;
  let workloadReport = null;

  if (hasOwnership) {
    if (!head.ok) {
      fail('Swarm mode requires a committed Git baseline SHA before init.', 1);
    }
    if (!fs.existsSync(ownershipArg)) {
      fail(`Ownership manifest not found: ${ownershipArg}`, 1);
    }
    const rawOwnership = readJson(ownershipArg);
    const val = validateOwnershipManifest(rawOwnership, frozenFiles);
    if (!val.ok) {
      fail('Invalid ownership.json manifest', 1, { status: 'INVALID_OWNERSHIP', errors: val.errors });
    }
    validatedOwnership = val.normalized;
    ownershipSha256 = val.sha256;

    const maxFilesPerLane = opts['max-files-per-lane'] !== undefined ? Number(opts['max-files-per-lane']) : undefined;
    if (maxFilesPerLane !== undefined && (!Number.isInteger(maxFilesPerLane) || maxFilesPerLane < 1)) {
      fail(`Invalid --max-files-per-lane value: "${opts['max-files-per-lane']}". Must be a positive integer.`, 1);
    }
    const maxLocPerLane = opts['max-loc-per-lane'] !== undefined ? Number(opts['max-loc-per-lane']) : undefined;
    if (maxLocPerLane !== undefined && (!Number.isInteger(maxLocPerLane) || maxLocPerLane < 1)) {
      fail(`Invalid --max-loc-per-lane value: "${opts['max-loc-per-lane']}". Must be a positive integer.`, 1);
    }
    workloadReport = evaluateSwarmWorkload(cwd, taskDir, validatedOwnership, {
      ...(maxFilesPerLane !== undefined ? { maxFilesPerLane } : {}),
      ...(maxLocPerLane !== undefined ? { maxLocPerLane } : {}),
      allowImbalanced: Boolean(opts['allow-imbalanced']),
    });
    if (workloadReport.blocked) {
      fail(
        'Swarm workload validation failed. Rebalance ownership.json / decouple cross-lane imports (or pass --allow-imbalanced to override explicitly).',
        1,
        { status: workloadReport.status, workload: workloadReport }
      );
    }

    // Query live OpenCode models to validate 2 distinct usable models (refuse single-agent degradation!)
    const opencodePath = resolveOpenCodeBinary();
    if (!opencodePath) {
      fail('`opencode` CLI not found. Cannot initialize dual-lane swarm.', 127);
    }
    const modelsRes = await spawnBinary(opencodePath, ['models'], cwd, 20);
    if (modelsRes.status !== 0) {
      fail('Failed to query `opencode models` during swarm init.', 1, {
        status: 'MODELS_QUERY_FAILED',
        stderr: (modelsRes.stderr || modelsRes.stdout || '').slice(0, 500),
      });
    }
    const liveModels = modelsRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const isSingle = val.mode === 'single';
    const preResolved = resolveAvailableModels(liveModels, isSingle
      ? { 'agent-01': validatedOwnership['agent-01'].primary_model }
      : {
          'agent-01': validatedOwnership['agent-01'].primary_model,
          'agent-02': validatedOwnership['agent-02'].primary_model,
        });
    const preReady = isSingle
      ? Boolean(preResolved.primaries['agent-01']?.available && preResolved.primaries['agent-01']?.resolved_id)
      : Boolean(preResolved.distinct_primaries);
    if (!preReady) {
      fail('Insufficient usable primary models for swarm. Refusing to wipe existing task artifacts.', 1, {
        status: 'PRIMARY_MODELS_NOT_READY',
        resolved: preResolved,
      });
    }
    if (opts.overwrite && fs.existsSync(taskDir)) {
      const wtClean = cleanupTaskWorktrees(cwd, taskDir, taskId, { deleteBranches: true });
      if (!wtClean.ok) {
        fail(`init --overwrite failed to clean existing worktrees: ${wtClean.errors.join('; ')}`, 1, {
          status: 'WORKTREE_CLEANUP_FAILED',
          errors: wtClean.errors,
        });
      }
      cleanTaskRuntimeArtifacts(taskDir);
    }
    fs.mkdirSync(taskDir, { recursive: true });
    fs.mkdirSync(path.join(taskDir, 'runner'), { recursive: true });
    fs.mkdirSync(path.join(taskDir, 'integration'), { recursive: true });
    for (const aid of val.lanes) fs.mkdirSync(path.join(taskDir, aid), { recursive: true });

    const regInit = initModelRegistry(taskDir, {
      primaries: isSingle
        ? { 'agent-01': validatedOwnership['agent-01'].primary_model }
        : {
            'agent-01': validatedOwnership['agent-01'].primary_model,
            'agent-02': validatedOwnership['agent-02'].primary_model,
          },
      availableModelsList: liveModels,
      singleLane: isSingle,
    });
    if (!regInit.ok) {
      fail(regInit.message || 'Insufficient models for swarm.', 1, {
        status: regInit.error,
        resolved: regInit.resolved,
      });
    }
    modelRegistry = regInit.registry;
    executionMode = 'swarm';

    const destOwnership = path.join(taskDir, 'ownership.json');
    writeJsonAtomic(destOwnership, validatedOwnership);
    if (opts.interfaces && fs.existsSync(path.resolve(opts.interfaces))) {
      fs.copyFileSync(path.resolve(opts.interfaces), path.join(taskDir, 'interfaces.md'));
    }

    for (const agentId of val.lanes) {
      const aState = createInitialAgentState(
        taskId,
        agentId,
        modelRegistry.agents[agentId].active_model,
        validatedOwnership[agentId].editable_files,
        head.stdout
      );
      aState.primary_model = modelRegistry.agents[agentId].primary_model;
      aState.used_fallback = modelRegistry.agents[agentId].used_fallback;
      writeJsonAtomic(path.join(taskDir, agentId, 'state.json'), aState);
    }
  } else if (opts.overwrite && fs.existsSync(taskDir)) {
    const wtClean = cleanupTaskWorktrees(cwd, taskDir, taskId, { deleteBranches: true });
    if (!wtClean.ok) {
      fail(`init --overwrite failed to clean existing worktrees: ${wtClean.errors.join('; ')}`, 1, {
        status: 'WORKTREE_CLEANUP_FAILED',
        errors: wtClean.errors,
      });
    }
    cleanTaskRuntimeArtifacts(taskDir);
  }

  const state = {
    version: VERSION,
    task_id: taskId,
    cwd,
    execution_mode: executionMode,
    model: primaryModel,
    fallback_model: fallbackModel,
    active_model: primaryModel,
    max_rework: maxRework,
    replan_count: 0,
    max_replan: maxReplan,
    swarm_runs: 0,
    resume_runs: 0,
    max_swarm_runs: maxSwarmRuns,
    max_repair_per_batch: maxRepairPerBatch,
    max_model_switch_per_batch: maxModelSwitchPerBatch,
    audit_iteration: 0,
    audit_rounds: 0,
    max_audit_rounds: DEFAULT_MAX_AUDIT_ROUNDS,
    require_plan_approval: Boolean(opts['require-plan-approval']),
    plan_approval: null,
    budget: maxCostUsd !== null ? { max_cost_usd: maxCostUsd, spent_usd: 0 } : null,
    foundation_commit: head.ok ? head.stdout : null,
    foundation_tag: tagName,
    branch: branch.ok ? branch.stdout : null,
    iteration: 0,
    rework_count: 0,
    session_id: null,
    status: 'INITIALIZED',
    frozen_files: frozenFiles,
    ...(executionMode === 'swarm' ? {
      lane_mode: validatedOwnership.mode || 'dual',
      execution_profile: validatedOwnership.execution_profile || 'full-swarm',
      phase1b_core_files: validatedOwnership.phase1b_core_files || [],
      ownership_sha256: ownershipSha256,
      workload: workloadReport,
      integration: null,
    } : {}),
    bypassed_guards: [
      ...(opts['allow-imbalanced'] ? ['allow-imbalanced'] : []),
      ...(!head.ok && opts['allow-no-commit'] ? ['allow-no-commit'] : []),
    ],
    open_findings: [],
    previous_open_findings: [],
    failover: createInitialFailoverState(primaryModel, fallbackModel, head.ok),
    last_exec_dir: null,
    last_verify: null,
    last_error: null,
    history: [],
    updated_at: new Date().toISOString(),
  };

  if (tagName && head.ok) {
    runGit(cwd, ['tag', '-f', tagName]);
  }
  writeJsonAtomic(stateFile, state);
  fs.mkdirSync(path.join(taskDir, 'iter-01'), { recursive: true });

  if (executionMode === 'swarm' && opts['baseline-cmd'] && String(opts['baseline-cmd']).trim()) {
    const baseCmd = String(opts['baseline-cmd']).trim();
    const baseRes = await spawnShellCommand(baseCmd, cwd, DEFAULT_TIMEOUT_SEC);
    const baseLogPath = path.join(taskDir, 'baseline-check.log');
    fs.writeFileSync(baseLogPath, redactSecrets(`${baseRes.stdout}${baseRes.stderr ? `\n--- STDERR ---\n${baseRes.stderr}` : ''}\n`), 'utf8');
    if (baseRes.timedOut || baseRes.status !== 0) {
      fail(`Shift-left baseline check ${baseRes.timedOut ? 'timed out' : `failed during init (exit ${baseRes.status})`}: ${baseCmd}`, baseRes.timedOut ? 124 : 1, {
        status: 'BASELINE_CHECK_FAILED',
        cmd: baseCmd,
        exit_code: baseRes.status,
        timed_out: baseRes.timedOut,
        log_file: baseLogPath,
      });
    }
    state.baseline_check = { cmd: baseCmd, passed: true, exit_code: 0, log_file: baseLogPath, at: new Date().toISOString() };
    writeJsonAtomic(stateFile, state);
  }

  if (executionMode === 'swarm' && opts['strict-plan']) {
    const planRes = evaluatePlanQuality(cwd, taskId, { 'allow-imbalanced': opts['allow-imbalanced'] });
    if (!planRes.ok) {
      fail('Strict plan check failed during init.', 1, { status: 'INCOMPLETE_PLAN', ...planRes });
    }
    state.strict_plan = true;
    state.plan_verified = true;
    writeJsonAtomic(stateFile, state);
  }

  out({
    state_file: stateFile,
    task_dir: taskDir,
    execution_mode: executionMode,
    foundation_commit: state.foundation_commit,
    foundation_tag: state.foundation_tag,
    branch: state.branch,
    model: state.model,
    fallback_model: state.fallback_model,
    ...(executionMode === 'swarm' ? {
      execution_profile: validatedOwnership.execution_profile || 'full-swarm',
      phase1b_core_files: validatedOwnership.phase1b_core_files || [],
      ownership_sha256: ownershipSha256,
      workload: workloadReport,
      agents: modelRegistry.mode === 'single'
        ? { 'agent-01': modelRegistry.agents['agent-01'].active_model }
        : {
            'agent-01': modelRegistry.agents['agent-01'].active_model,
            'agent-02': modelRegistry.agents['agent-02'].active_model,
          },
    } : {}),
    frozen_files: state.frozen_files,
    gitignore_warning: gitignoreHasDuo
      ? null
      : 'Consider adding `.duo-loop/` to .gitignore so loop artifacts stay out of git commits.',
  });
}

async function cmdRun(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const taskId = opts.task;
  if (!taskId) fail('Missing required flag --task <TASK-ID>');
  validateTaskId(taskId);

  const stateFile = statePathOf(cwd, taskId);
  if (!fs.existsSync(stateFile)) fail(`Task not initialized. Run init first: ${stateFile}`);

  const opencodePath = resolveOpenCodeBinary();
  if (!opencodePath) {
    fail('`opencode` CLI not found in PATH. Install OpenCode and run `opencode_runner.mjs doctor`.', 127);
  }

  // F-12: Acquire .lock BEFORE reading state.json so concurrent writers cannot race state updates.
  const releaseLock = acquireLock(cwd, taskId, 'run');
  try {
    if (!fs.existsSync(stateFile)) fail(`Task not initialized. Run init first: ${stateFile}`);
    const state = readJson(stateFile);
    const taskDir = taskDirOf(cwd, taskId);
    const isSwarm = state.execution_mode === 'swarm' || fs.existsSync(path.join(taskDir, 'ownership.json'));

    const adaptiveDefaultTimeout =
      isSwarm && Number.isFinite(Number(state.workload?.recommended_timeout_sec)) && Number(state.workload.recommended_timeout_sec) > 0
        ? Number(state.workload.recommended_timeout_sec)
        : DEFAULT_TIMEOUT_SEC;
    const timeoutSec = opts['timeout-sec'] !== undefined ? Number(opts['timeout-sec']) : adaptiveDefaultTimeout;
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      fail(`Invalid --timeout-sec value: "${opts['timeout-sec']}". Must be a positive number.`, 1);
    }
    const retryDelayMs = opts['retry-delay-ms'] !== undefined ? Number(opts['retry-delay-ms']) : DEFAULT_RETRY_DELAY_MS;
    if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
      fail(`Invalid --retry-delay-ms value: "${opts['retry-delay-ms']}". Must be a non-negative number.`, 1);
    }

    // Track ALL explicit bypass flags in bypassed_guards.
    const runBypasses = [];
    if (opts['force-override']) runBypasses.push('force-override');
    if (opts['allow-imbalanced']) runBypasses.push('allow-imbalanced');
    if (opts['no-syntax-check']) runBypasses.push('no-syntax-check');
    if (opts['no-cross-lane-check']) runBypasses.push('no-cross-lane-check');
    if (opts['allow-no-change']) runBypasses.push('allow-no-change');
    if (opts['skip-ollama']) runBypasses.push('skip-ollama');

    // F-24: Validate --spent-usd strictly and persist before returning BUDGET_EXHAUSTED.
    let budgetMutated = false;
    if (opts['spent-usd'] !== undefined) {
      const spent = Number(opts['spent-usd']);
      if (!Number.isFinite(spent) || spent < 0) {
        fail(`Invalid --spent-usd value: "${opts['spent-usd']}". Must be a finite number >= 0.`, 1);
      }
      state.budget = { ...(state.budget || {}), spent_usd: spent, accounting_mode: 'manual' };
      budgetMutated = true;
    }

    const persistIfMutated = () => {
      if (budgetMutated || runBypasses.length > 0) {
        addBypassedGuards(state, runBypasses);
        state.updated_at = new Date().toISOString();
        writeJsonAtomic(stateFile, state);
      }
    };

    assertBranchMatch(cwd, state);

    const maxRework = Number(state.max_rework || DEFAULT_MAX_REWORK);
    const reworkCount = Number(state.rework_count || 0);
    const maxReplan = Number(state.max_replan || DEFAULT_MAX_REPLAN);
    const replanCount = Number(state.replan_count || 0);
    // F-17: Allow Phase 2 run after REPLAN when replan_count <= max_replan even if rework_count === max_rework.
    const isPostReplan = state.status === 'REPLAN' && replanCount > 0 && replanCount <= maxReplan;

    if (state.budget?.max_cost_usd && Number(state.budget.spent_usd || 0) >= Number(state.budget.max_cost_usd) && !opts['force-override']) {
      state.last_error = `Budget limit ($${state.budget.max_cost_usd}) reached (spent $${state.budget.spent_usd || 0}).`;
      addBypassedGuards(state, runBypasses);
      state.updated_at = new Date().toISOString();
      writeJsonAtomic(stateFile, state);
      fail(
        `Budget limit ($${state.budget.max_cost_usd}) reached (spent $${state.budget.spent_usd || 0}). STOP and escalate to user.`,
        2,
        { status: 'BUDGET_EXHAUSTED', escalation_required: true, action: 'ESCALATE_TO_USER', budget: state.budget }
      );
    }

    if (isSwarm) {
      const maxSwarmRuns = Number(state.max_swarm_runs || DEFAULT_MAX_SWARM_RUNS);
      const swarmRuns = Number(state.swarm_runs || 0);
      const resumeRuns = Number(state.resume_runs || 0);

      const stateRepairLimit = Number.isInteger(state.max_repair_per_batch) ? state.max_repair_per_batch : DEFAULT_MAX_REPAIR_PER_BATCH;
      const stateSwitchLimit = Number.isInteger(state.max_model_switch_per_batch) ? state.max_model_switch_per_batch : DEFAULT_MAX_MODEL_SWITCH_PER_BATCH;
      const maxRepairPerBatch = opts['max-repair-per-batch'] !== undefined ? Number(opts['max-repair-per-batch']) : stateRepairLimit;
      if (!Number.isInteger(maxRepairPerBatch) || maxRepairPerBatch < 0) {
        fail(`Invalid --max-repair-per-batch value: "${opts['max-repair-per-batch']}". Must be a non-negative integer.`, 1);
      }
      const maxModelSwitchPerBatch = opts['max-model-switch-per-batch'] !== undefined ? Number(opts['max-model-switch-per-batch']) : stateSwitchLimit;
      if (!Number.isInteger(maxModelSwitchPerBatch) || maxModelSwitchPerBatch < 0) {
        fail(`Invalid --max-model-switch-per-batch value: "${opts['max-model-switch-per-batch']}". Must be a non-negative integer.`, 1);
      }
      if (
        (opts['max-repair-per-batch'] !== undefined && maxRepairPerBatch !== stateRepairLimit) ||
        (opts['max-model-switch-per-batch'] !== undefined && maxModelSwitchPerBatch !== stateSwitchLimit)
      ) {
        if (!opts['force-override']) {
          fail(
            `Cannot override init batch limits (max_repair_per_batch=${stateRepairLimit}, max_model_switch_per_batch=${stateSwitchLimit}) without --force-override.`,
            1,
            { status: 'BATCH_LIMIT_OVERRIDE_BLOCKED' }
          );
        }
        runBypasses.push('override-batch-limits');
      }

      if ((opts['require-plan-approval'] || state.require_plan_approval === true) && state.plan_approval?.approved !== true) {
        persistIfMutated();
        fail(
          'Phase 1A plan and cost approval required before swarm run. Run `approve-plan` after user approval.',
          1,
          { status: 'PLAN_APPROVAL_REQUIRED', task_id: taskId }
        );
      }

      const isSingleLaneTask = state.lane_mode === 'single';
      const agentsArg = String(opts.agents || 'all').trim().toLowerCase();
      const targetAgents = agentsArg === 'all'
        ? (isSingleLaneTask ? ['agent-01'] : ['agent-01', 'agent-02'])
        : agentsArg.split(',').map((s) => s.trim()).filter((s) => (isSingleLaneTask ? s === 'agent-01' : (s === 'agent-01' || s === 'agent-02')));
      if (targetAgents.length === 0) {
        fail(`Invalid --agents value: "${opts.agents}".${isSingleLaneTask ? " Single-lane task allows only 'all' or 'agent-01'." : " Use 'all', 'agent-01', 'agent-02', or 'agent-01,agent-02'."}`, 1);
      }

      // Check ownership validity & digest inside lock BEFORE unloading Ollama or spawning lanes.
      const ownershipPath = path.join(taskDir, 'ownership.json');
      if (!fs.existsSync(ownershipPath)) {
        persistIfMutated();
        fail(`Missing ${ownershipPath}`, 1, { status: 'MISSING_OWNERSHIP' });
      }
      const ownVal = validateOwnershipManifest(readJson(ownershipPath), state.frozen_files || []);
      if (!ownVal.ok) {
        persistIfMutated();
        fail('Invalid ownership.json manifest', 1, { status: 'INVALID_OWNERSHIP', errors: ownVal.errors });
      }
      const liveDigest = computeOwnershipDigest(ownVal.normalized);
      if (state.ownership_sha256 && state.ownership_sha256 !== liveDigest) {
        persistIfMutated();
        fail(
          'ownership.json digest changed since init (immutable ownership violation). Use L2 replan to update ownership explicitly.',
          3,
          {
            status: 'OWNERSHIP_MUTATED',
            expected_sha256: state.ownership_sha256,
            actual_sha256: liveDigest,
          }
        );
      }

      // F-14: Check repair_exhausted and swarm_runs cap across repeated resumes.
      if (opts.resume && !opts['force-override']) {
        const exhaustedLane = targetAgents.find((aid) => {
          const aSt = fs.existsSync(path.join(taskDir, aid, 'state.json'))
            ? readJson(path.join(taskDir, aid, 'state.json'))
            : null;
          return aSt && Number(aSt.iteration) === Number(state.iteration || 0) && aSt.repair_exhausted === true;
        });
        if (exhaustedLane) {
          persistIfMutated();
          fail(
            `Cannot --resume: ${exhaustedLane} repair budget is already exhausted for iter-${pad2(state.iteration || 1)}.`,
            1,
            { status: 'REPAIR_EXHAUSTED', agent_id: exhaustedLane, repair_exhausted: true }
          );
        }
      }

      const allowCrashResume = Boolean(opts.resume && isNonExhaustedCrashStatus(state.status) && resumeRuns < maxSwarmRuns);
      if (!opts['force-override'] && ((!opts.resume && swarmRuns >= maxSwarmRuns) || (opts.resume && (resumeRuns >= maxSwarmRuns || (swarmRuns >= maxSwarmRuns && !allowCrashResume))))) {
        persistIfMutated();
        fail(
          `Max swarm_runs limit (${maxSwarmRuns}) reached for ${taskId}. STOP and escalate directly to user.`,
          2,
          {
            status: 'MAX_SWARM_RUNS_REACHED',
            escalation_required: true,
            action: 'ESCALATE_TO_USER',
            swarm_runs: swarmRuns,
            resume_runs: resumeRuns,
            max_swarm_runs: maxSwarmRuns,
          }
        );
      }

      const reworkExhausted =
        state.status === 'MAX_REWORK_REACHED' ||
        reworkCount > maxRework ||
        (!opts.resume && reworkCount >= maxRework && state.status !== 'REWORK' && !isPostReplan);
      if (reworkExhausted && !opts['force-override']) {
        persistIfMutated();
        fail(
          `Max rework limit (${maxRework}) reached after rework #${Math.min(reworkCount, maxRework)} for ${taskId}. STOP and escalate directly to user (decide L2 replan, REJECT, or pass --force-override after explicit user approval).`,
          2,
          {
            status: 'MAX_REWORK_REACHED',
            escalation_required: true,
            action: 'ESCALATE_TO_USER',
            rework_count: reworkCount,
            max_rework: maxRework,
          }
        );
      }

      const defaultStallSec = timeoutSec > DEFAULT_STALL_TIMEOUT_SEC ? DEFAULT_STALL_TIMEOUT_SEC : 0;
      const stallTimeoutSec = opts['stall-timeout-sec'] !== undefined ? Number(opts['stall-timeout-sec']) : defaultStallSec;
      if (!Number.isFinite(stallTimeoutSec) || stallTimeoutSec < 0) {
        fail(`Invalid --stall-timeout-sec value: "${opts['stall-timeout-sec']}". Must be a non-negative number.`, 1);
      }
      const linkDeps = !Boolean(opts['no-link-deps']);
      const laneSelfTests = {
        ...(opts['lane-cmd-a1'] ? { 'agent-01': String(opts['lane-cmd-a1']) } : {}),
        ...(opts['lane-cmd-a2'] ? { 'agent-02': String(opts['lane-cmd-a2']) } : {}),
      };
      const batchMode = opts['batch-mode'] !== undefined ? String(opts['batch-mode']).trim().toLowerCase() : 'auto';
      if (!['auto', 'halves', 'off'].includes(batchMode)) {
        fail(`Invalid --batch-mode value: "${opts['batch-mode']}". Use 'auto', 'halves', or 'off'.`, 1);
      }
      const batchesPerLane = opts['batches-per-lane'] !== undefined ? Number(opts['batches-per-lane']) : null;
      if (batchesPerLane !== null && (!Number.isInteger(batchesPerLane) || batchesPerLane < 1)) {
        fail(`Invalid --batches-per-lane value: "${opts['batches-per-lane']}". Must be a positive integer.`, 1);
      }
      const maxFilesPerBatch = opts['max-files-per-batch'] !== undefined ? Number(opts['max-files-per-batch']) : null;
      if (maxFilesPerBatch !== null && (!Number.isInteger(maxFilesPerBatch) || maxFilesPerBatch < 1)) {
        fail(`Invalid --max-files-per-batch value: "${opts['max-files-per-batch']}". Must be a positive integer.`, 1);
      }

      if (opts['require-plan-check'] || state.strict_plan === true) {
        const planRes = evaluatePlanQuality(cwd, taskId, { 'allow-imbalanced': opts['allow-imbalanced'] });
        if (!planRes.ok) {
          persistIfMutated();
          fail('Shift-left pre-run plan quality gate failed before spawning OpenCode lanes.', 1, {
            status: 'INCOMPLETE_PLAN',
            ...planRes,
          });
        }
        state.plan_verified = true;
      }

      persistIfMutated();

      // Only unload local Ollama inside lock, after ownership/cap checks, when at least one lane will spawn.
      const willSpawnLane = !opts.resume || targetAgents.some((aid) => {
        const aFile = path.join(taskDir, aid, 'state.json');
        if (!fs.existsSync(aFile)) return true;
        try {
          const aSt = readJson(aFile);
          return !(aSt.status === 'READY' && aSt.base_commit === state.foundation_commit);
        } catch {
          return true;
        }
      });

      let ollamaUnload = { skipped: true, reason: willSpawnLane ? 'flag_or_env' : 'no_lane_to_spawn' };
      if (willSpawnLane && !opts['skip-ollama'] && process.env.DUO_SKIP_OLLAMA_UNLOAD !== '1') {
        ollamaUnload = await unloadOllamaModel({
          host: opts['ollama-host'] || null,
          model: opts['ollama-model'] || null,
        });
        if (!ollamaUnload?.ok && !ollamaUnload?.skipped) {
          process.stderr.write(`[ollama-unload warning] ${redactSecrets(ollamaUnload?.error || 'Failed to unload local Ollama model')}\n`);
        }
      }

      const res = await runSwarmIteration({
        repoCwd: cwd,
        taskDir,
        taskId,
        stateFile,
        state,
        opencodePath,
        targetAgents,
        resumeMode: Boolean(opts.resume),
        timeoutSec,
        stallTimeoutSec,
        retryDelayMs,
        integrationCmd: typeof opts['integration-cmd'] === 'string' ? opts['integration-cmd'] : '',
        allowNoChange: Boolean(opts['allow-no-change']),
        linkDeps,
        laneSelfTests,
        batchMode,
        batchesPerLane,
        maxFilesPerBatch,
        syntaxCheck: !Boolean(opts['no-syntax-check']),
        crossLaneCheck: !Boolean(opts['no-cross-lane-check']),
        maxRepairPerBatch,
        maxModelSwitchPerBatch,
        coordLockHeld: true,
        forceOverride: Boolean(opts['force-override']),
      });
      const outPayload = { ...res.payload, ollama_unload: ollamaUnload };
      if (res.ok) out(outPayload, 0);
      fail(`Swarm run ended with status ${outPayload.status}`, res.exitCode, outPayload);
    }

    // Legacy single-lane mode
    const promptFile = opts['prompt-file'];
    if (!promptFile) fail('Missing required flag --prompt-file <path>');

    const promptFileAbs = path.resolve(promptFile);
    if (!fs.existsSync(promptFileAbs)) fail(`Prompt file not found: ${promptFileAbs}`);

    if (opts.mode !== undefined && opts.mode !== 'new' && opts.mode !== 'continue') {
      fail(`Invalid --mode value: "${opts.mode}". Use 'new' or 'continue'.`, 1);
    }
    const mode = opts.mode || (state.session_id ? 'continue' : 'new');
    const primaryModel = opts.model || state.model || DEFAULT_PRIMARY_MODEL;
    const fallbackDefault = state.fallback_model !== undefined ? state.fallback_model : DEFAULT_FALLBACK_MODEL;
    const fallbackModel = normalizeFallbackModel(opts['fallback-model'], opts['no-fallback'], fallbackDefault);

    // F-20: Enforce max_rework regardless of --mode new (while allowing L2 post-REPLAN).
    const legacyReworkExhausted =
      state.status === 'MAX_REWORK_REACHED' ||
      reworkCount > maxRework ||
      (reworkCount >= maxRework && state.status !== 'REWORK' && !isPostReplan);
    if (legacyReworkExhausted && !opts['force-override']) {
      persistIfMutated();
      fail(
        `Max rework limit (${maxRework}) reached for ${taskId}. STOP and escalate directly to user (or pass --force-override after explicit user approval).`,
        2,
        {
          status: 'MAX_REWORK_REACHED',
          escalation_required: true,
          action: 'ESCALATE_TO_USER',
          rework_count: reworkCount,
          max_rework: maxRework,
        }
      );
    }

    persistIfMutated();

    const nextIter = (state.iteration || 0) + 1;
    const iterDir = path.join(taskDir, `iter-${pad2(nextIter)}`);
    fs.mkdirSync(iterDir, { recursive: true });

    const prevFailover = state.failover && typeof state.failover === 'object' ? state.failover : {};
    const cumulativeFailovers = Number(prevFailover.failover_count || 0);
    const persistFailover = (patch) => {
      state.failover = {
        ...createInitialFailoverState(primaryModel, fallbackModel, Boolean(state.foundation_commit)),
        ...state.failover,
        ...patch,
      };
      state.active_model = state.failover.active_model;
      state.updated_at = new Date().toISOString();
      writeJsonAtomic(stateFile, state);
    };

    const recordLegacyUsage = (stdoutText) => {
      const usage = extractUsageCostUsd(stdoutText);
      if (usage.hasUsageCost) {
        state.budget = {
          ...(state.budget || {}),
          spent_usd: Number((Number(state.budget?.spent_usd || 0) + usage.costUsd).toFixed(6)),
          accounting_mode: 'cli_usage',
        };
      }
    };

    // Always begin each new iteration on primary (DeepSeek recovery check).
    state.failover = {
      ...createInitialFailoverState(primaryModel, fallbackModel, Boolean(state.foundation_commit)),
      failover_count: cumulativeFailovers,
    };
    state.active_model = primaryModel;
    state.updated_at = new Date().toISOString();
    writeJsonAtomic(stateFile, state);

    const resumeSessionId = mode === 'continue' && state.session_id ? state.session_id : null;
    const shortInstruction = resumeSessionId
      ? `Read the attached handoff file for ${taskId} iteration ${nextIter}, apply only the requested rework while preserving passing work and respecting Frozen Files in spec.md, run relevant tests, and report concisely.`
      : `Read the attached handoff file for ${taskId} iteration ${nextIter} and .duo-loop/${taskId}/spec.md, implement from the foundation baseline while respecting Frozen Files, run verification tests, and report concisely.`;

    const runAttempt = async (modelId, sid, filePath = promptFileAbs, instruction = shortInstruction) => {
      const args = [
        'run',
        '--standalone',
        '--format', 'json',
        '--auto',
        '--model', modelId,
        ...(sid ? ['--session', sid] : []),
        '--file', filePath,
        instruction,
      ];
      const res = await spawnBinary(opencodePath, args, cwd, timeoutSec);
      recordLegacyUsage(res.stdout);
      const parsed = extractExecProgress(res.stdout);
      const classification = classifyAttemptFailure({
        status: res.status,
        timedOut: res.timedOut,
        signal: res.signal,
        stdout: res.stdout,
        stderr: res.stderr,
        parsedErrors: parsed.errors,
      });
      const rateLimited = classification.category === 'RATE_LIMIT' || detectRateLimit(res.stdout, res.stderr, parsed.errors);
      return { modelId, sid, res, parsed, classification, rateLimited };
    };

    const shortModelName = (id) => {
      if (!id) return 'none';
      if (/deepseek/i.test(id)) return 'DeepSeek';
      if (/muse/i.test(id)) return 'Muse Ember';
      if (/mimo/i.test(id)) return 'MiMo';
      if (/big-pickle/i.test(id)) return 'Big Pickle';
      return id;
    };

    const finalizeRun = ({
      attemptObj,
      usedFallback,
      retryCount,
      failoverState,
      failoverCategory,
      failoverReason,
      recoveryFile,
      status,
      exitCode,
      violations,
      extraErrors = [],
    }) => {
      const reportPath = path.join(iterDir, 'exec-report.jsonl');
      const stderrPath = path.join(iterDir, 'exec-stderr.log');
      const safeStdout = redactSecrets(attemptObj.res.stdout);
      const safeStderr = redactSecrets(attemptObj.res.stderr);
      const safeFailoverReason = failoverReason ? redactSecrets(failoverReason) : null;
      const safeSummary = redactSecrets(attemptObj.parsed.lastText || '');
      const safeErrors = [...extraErrors, ...attemptObj.parsed.errors].slice(0, 5).map((e) => redactSecrets(String(e)));

      fs.writeFileSync(reportPath, safeStdout, 'utf8');
      fs.writeFileSync(stderrPath, safeStderr, 'utf8');

      state.iteration = nextIter;
      state.model = primaryModel;
      state.fallback_model = fallbackModel;
      state.active_model = attemptObj.modelId;
      state.session_id = attemptObj.parsed.sessionId || (mode === 'continue' ? state.session_id : null);
      state.status = status;
      state.last_exec_dir = iterDir;
      state.last_error = exitCode === 0
        ? null
        : redactSecrets(safeFailoverReason || attemptObj.parsed.errors[0] || safeStderr.slice(-500) || status);
      state.history.push({
        iteration: nextIter,
        mode: resumeSessionId ? 'continue' : 'new',
        model: attemptObj.modelId,
        used_fallback: usedFallback,
        retry_count: retryCount,
        failover_state: failoverState,
        failover_category: failoverCategory || null,
        failover_reason: safeFailoverReason,
        recovery_file: recoveryFile || null,
        session_id: attemptObj.parsed.sessionId || resumeSessionId,
        status,
        frozen_violations: violations,
        at: new Date().toISOString(),
      });
      state.updated_at = new Date().toISOString();
      writeJsonAtomic(stateFile, state);

      const payload = {
        task_id: taskId,
        iteration: nextIter,
        mode: resumeSessionId ? 'continue' : 'new',
        model: attemptObj.modelId,
        primary_model: primaryModel,
        fallback_model: fallbackModel,
        used_fallback: usedFallback,
        retry_count: retryCount,
        failover_state: failoverState,
        failover_category: failoverCategory || null,
        failover_reason: safeFailoverReason,
        recovery_file: recoveryFile || null,
        session_id: state.session_id,
        status,
        exit_code: attemptObj.res.status,
        timed_out: attemptObj.res.timedOut,
        rate_limited: attemptObj.rateLimited,
        frozen_violations: violations,
        report_file: reportPath,
        stderr_file: stderrPath,
        summary: safeSummary,
        errors: safeErrors,
      };

      if (exitCode === 0) out(payload, 0);
      fail(`Execution ended with status ${status}`, exitCode, payload);
    };

    // 1. Primary attempt
    let attempt = await runAttempt(primaryModel, resumeSessionId);
    let retryCount = 0;
    let recoveryFile = null;
    let fz = checkFrozenSafe(cwd, state.foundation_commit, state.frozen_files);
    if (!fz.ok) fail(`Audit error checking frozen files: ${fz.error}`, 1, { status: 'AUDIT_ERROR' });
    let violations = fz.violations;
    if (violations.length > 0) {
      finalizeRun({
        attemptObj: attempt,
        usedFallback: false,
        retryCount,
        failoverState: state.failover.state,
        failoverCategory: null,
        failoverReason: null,
        recoveryFile: null,
        status: 'SCOPE_VIOLATION',
        exitCode: 3,
        violations,
      });
    }

    // 2. Happy path
    if (!attempt.classification.failed) {
      finalizeRun({
        attemptObj: attempt,
        usedFallback: false,
        retryCount,
        failoverState: FAILOVER_STATES.PRIMARY_ACTIVE,
        failoverCategory: null,
        failoverReason: null,
        recoveryFile: null,
        status: 'EXECUTED',
        exitCode: 0,
        violations,
      });
    }

    // 3. Global auth failure, shared free-quota exhaustion, or non-operational failures never retry or failover
    if (attempt.classification.globalAuthFailure || attempt.classification.freeQuotaExhausted) {
      const evName = attempt.classification.freeQuotaExhausted ? 'FREE_QUOTA_EXHAUSTED' : 'GLOBAL_AUTH_FAILURE';
      appendModelSwitchLog(taskDir, {
        state: FAILOVER_STATES.STOP_ESCALATION,
        event: evName,
        from: primaryModel,
        to: 'human',
        category: attempt.classification.category,
        reason: attempt.classification.reason,
      });
      persistFailover({
        state: FAILOVER_STATES.STOP_ESCALATION,
        primary_status: 'FAILED',
        last_category: attempt.classification.category,
        last_reason: redactSecrets(attempt.classification.reason),
        last_switch_at: new Date().toISOString(),
      });
      finalizeRun({
        attemptObj: attempt,
        usedFallback: false,
        retryCount,
        failoverState: FAILOVER_STATES.STOP_ESCALATION,
        failoverCategory: attempt.classification.category,
        failoverReason: attempt.classification.reason,
        recoveryFile: null,
        status: 'STOP_ESCALATION',
        exitCode: 43,
        violations,
      });
    }
    if (!attempt.classification.operational) {
      const exitCode = attempt.res.status > 0 ? attempt.res.status : 1;
      finalizeRun({
        attemptObj: attempt,
        usedFallback: false,
        retryCount,
        failoverState: FAILOVER_STATES.PRIMARY_ACTIVE,
        failoverCategory: attempt.classification.category,
        failoverReason: attempt.classification.reason,
        recoveryFile: null,
        status: 'EXEC_ERROR',
        exitCode,
        violations,
      });
    }

    // 4. Bounded retry on primary for eligible operational errors (TIMEOUT has maxRetries = 0)
    let cls = attempt.classification;
    if (cls.maxRetries > 0) {
      if (state.budget?.max_cost_usd && Number(state.budget.spent_usd || 0) >= Number(state.budget.max_cost_usd) && !opts['force-override']) {
        finalizeRun({
          attemptObj: attempt,
          usedFallback: false,
          retryCount,
          failoverState: FAILOVER_STATES.STOP_ESCALATION,
          failoverCategory: 'BUDGET_EXHAUSTED',
          failoverReason: `Budget limit ($${state.budget.max_cost_usd}) reached before retry.`,
          recoveryFile: null,
          status: 'BUDGET_EXHAUSTED',
          exitCode: 2,
          violations,
        });
      }
      retryCount = 1;
      const delayMs = cls.freshSessionOnRetry
        ? 0
        : (cls.useRetryAfter
            ? extractRetryAfterMs(`${attempt.res.stderr}\n${attempt.parsed.errors.join('\n')}`, retryDelayMs)
            : retryDelayMs);

      const retryReason = `${shortModelName(primaryModel)} ${cls.category} — retrying primary once (delay ${delayMs}ms)`;
      persistFailover({
        state: FAILOVER_STATES.PRIMARY_RETRY,
        retry_count: retryCount,
        last_category: cls.category,
        last_reason: retryReason,
        last_switch_at: new Date().toISOString(),
      });
      appendModelSwitchLog(taskDir, {
        state: FAILOVER_STATES.PRIMARY_RETRY,
        event: 'PRIMARY_RETRY',
        from: primaryModel,
        to: primaryModel,
        category: cls.category,
        reason: retryReason,
      });

      await sleep(delayMs);
      const retrySid = cls.freshSessionOnRetry ? null : (attempt.parsed.sessionId || resumeSessionId);
      attempt = await runAttempt(primaryModel, retrySid);
      fz = checkFrozenSafe(cwd, state.foundation_commit, state.frozen_files);
      if (!fz.ok) fail(`Audit error checking frozen files: ${fz.error}`, 1, { status: 'AUDIT_ERROR' });
      violations = fz.violations;
      if (violations.length > 0) {
        finalizeRun({
          attemptObj: attempt,
          usedFallback: false,
          retryCount,
          failoverState: state.failover.state,
          failoverCategory: cls.category,
          failoverReason: null,
          recoveryFile: null,
          status: 'SCOPE_VIOLATION',
          exitCode: 3,
          violations,
        });
      }

      if (!attempt.classification.failed) {
        persistFailover({
          state: FAILOVER_STATES.PRIMARY_ACTIVE,
          primary_status: 'ACTIVE',
          retry_count: retryCount,
          last_category: cls.category,
          last_reason: null,
        });
        finalizeRun({
          attemptObj: attempt,
          usedFallback: false,
          retryCount,
          failoverState: FAILOVER_STATES.PRIMARY_ACTIVE,
          failoverCategory: cls.category,
          failoverReason: null,
          recoveryFile: null,
          status: 'EXECUTED',
          exitCode: 0,
          violations,
        });
      }

      cls = attempt.classification;
      if (cls.globalAuthFailure || cls.freeQuotaExhausted) {
        const evName = cls.freeQuotaExhausted ? 'FREE_QUOTA_EXHAUSTED' : 'GLOBAL_AUTH_FAILURE';
        appendModelSwitchLog(taskDir, {
          state: FAILOVER_STATES.STOP_ESCALATION,
          event: evName,
          from: primaryModel,
          to: 'human',
          category: cls.category,
          reason: cls.reason,
        });
        persistFailover({
          state: FAILOVER_STATES.STOP_ESCALATION,
          primary_status: 'FAILED',
          last_category: cls.category,
          last_reason: redactSecrets(cls.reason),
          last_switch_at: new Date().toISOString(),
        });
        finalizeRun({
          attemptObj: attempt,
          usedFallback: false,
          retryCount,
          failoverState: FAILOVER_STATES.STOP_ESCALATION,
          failoverCategory: cls.category,
          failoverReason: cls.reason,
          recoveryFile: null,
          status: 'STOP_ESCALATION',
          exitCode: 43,
          violations,
        });
      }
      if (!cls.operational) {
        finalizeRun({
          attemptObj: attempt,
          usedFallback: false,
          retryCount,
          failoverState: FAILOVER_STATES.PRIMARY_ACTIVE,
          failoverCategory: cls.category,
          failoverReason: cls.reason,
          recoveryFile: null,
          status: 'EXEC_ERROR',
          exitCode: attempt.res.status > 0 ? attempt.res.status : 1,
          violations,
        });
      }
    }

    // 5. Fallback disabled or same as primary -> stop escalation
    if (!fallbackModel || fallbackModel === primaryModel) {
      const stopReason = `${shortModelName(primaryModel)} ${cls.category}${retryCount > 0 ? ' -> retry exhausted' : ''} (fallback disabled)`;
      persistFailover({
        state: FAILOVER_STATES.STOP_ESCALATION,
        primary_status: 'FAILED',
        fallback_status: 'DISABLED',
        retry_count: retryCount,
        last_category: cls.category,
        last_reason: stopReason,
        last_switch_at: new Date().toISOString(),
      });
      appendModelSwitchLog(taskDir, {
        state: FAILOVER_STATES.STOP_ESCALATION,
        event: 'NO_FALLBACK',
        from: primaryModel,
        to: 'none',
        category: cls.category,
        reason: stopReason,
      });

      const status = cls.category === 'TIMEOUT'
        ? 'TIMEOUT'
        : cls.category === 'RATE_LIMIT'
          ? 'RATE_LIMITED'
          : 'STOP_ESCALATION';
      const exitCode = cls.category === 'TIMEOUT'
        ? 124
        : cls.category === 'RATE_LIMIT'
          ? 42
          : 43;
      finalizeRun({
        attemptObj: attempt,
        usedFallback: false,
        retryCount,
        failoverState: FAILOVER_STATES.STOP_ESCALATION,
        failoverCategory: cls.category,
        failoverReason: stopReason,
        recoveryFile: null,
        status,
        exitCode,
        violations,
      });
    }

    if (state.budget?.max_cost_usd && Number(state.budget.spent_usd || 0) >= Number(state.budget.max_cost_usd) && !opts['force-override']) {
      finalizeRun({
        attemptObj: attempt,
        usedFallback: false,
        retryCount,
        failoverState: FAILOVER_STATES.STOP_ESCALATION,
        failoverCategory: 'BUDGET_EXHAUSTED',
        failoverReason: `Budget limit ($${state.budget.max_cost_usd}) reached before fallback.`,
        recoveryFile: null,
        status: 'BUDGET_EXHAUSTED',
        exitCode: 2,
        violations,
      });
    }

    // 6. FAILOVER_CHECKPOINT: persist redacted primary logs + write recovery.md
    fs.writeFileSync(path.join(iterDir, 'exec-report-primary.jsonl'), redactSecrets(attempt.res.stdout), 'utf8');
    fs.writeFileSync(path.join(iterDir, 'exec-stderr-primary.log'), redactSecrets(attempt.res.stderr), 'utf8');

    const gitStatusRes = runGit(cwd, ['status', '--short', '--untracked-files=all'], { trim: false });
    const gitDiffStatRes = state.foundation_commit
      ? runGit(cwd, ['diff', '--stat', state.foundation_commit])
      : runGit(cwd, ['diff', '--stat']);
    const changedFiles = gitStatusRes.ok && gitStatusRes.stdout
      ? gitStatusRes.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.slice(3).trim()).filter((f) => f && !f.startsWith('.duo-loop/'))
      : [];

    const recoveryPath = path.join(iterDir, 'recovery.md');
    const recoveryRel = `.duo-loop/${taskId}/iter-${pad2(nextIter)}/recovery.md`;
    const primarySessionId = attempt.parsed.sessionId || resumeSessionId || null;
    const specRel = `.duo-loop/${taskId}/spec.md`;
    const handoffRel = path.relative(cwd, promptFileAbs).replace(/\\/g, '/');

    const recoveryMd = buildRecoveryMarkdown({
      taskId,
      iteration: nextIter,
      primaryModel,
      fallbackModel,
      failureCategory: cls.category,
      failureReason: cls.reason,
      retryCount,
      sessionId: primarySessionId,
      handoffPath: handoffRel,
      specPath: specRel,
      gitStatusShort: gitStatusRes.ok ? gitStatusRes.stdout : '',
      gitDiffStat: gitDiffStatRes.ok ? gitDiffStatRes.stdout : '',
      changedFiles,
      progress: attempt.parsed,
    });
    fs.writeFileSync(recoveryPath, recoveryMd, 'utf8');
    recoveryFile = recoveryRel;

    const checkpointReason = `Checkpoint saved to ${recoveryRel} (${changedFiles.length} changed file(s))`;
    persistFailover({
      state: FAILOVER_STATES.FAILOVER_CHECKPOINT,
      primary_status: 'FAILED',
      retry_count: retryCount,
      last_category: cls.category,
      last_reason: checkpointReason,
      last_switch_at: new Date().toISOString(),
      recovery_file: recoveryRel,
    });
    appendModelSwitchLog(taskDir, {
      state: FAILOVER_STATES.FAILOVER_CHECKPOINT,
      event: 'CHECKPOINT_SAVED',
      from: primaryModel,
      to: fallbackModel,
      category: cls.category,
      reason: checkpointReason,
    });

    // 7. FALLBACK_ACTIVE: run MiMo with recovery.md (keep session if compatible)
    const failoverReason = `${shortModelName(primaryModel)} ${cls.category}${retryCount > 0 ? ' -> retry exhausted' : ''} -> ${shortModelName(fallbackModel)} activated`;
    persistFailover({
      state: FAILOVER_STATES.FALLBACK_ACTIVE,
      active_model: fallbackModel,
      primary_status: 'FAILED',
      fallback_status: 'ACTIVE',
      retry_count: retryCount,
      last_category: cls.category,
      last_reason: failoverReason,
      last_switch_at: new Date().toISOString(),
      recovery_file: recoveryRel,
    });
    appendModelSwitchLog(taskDir, {
      state: FAILOVER_STATES.FALLBACK_ACTIVE,
      event: 'FAILOVER_ACTIVATED',
      from: primaryModel,
      to: fallbackModel,
      category: cls.category,
      reason: failoverReason,
    });

    const fallbackInstruction = `Read ${recoveryRel}, ${handoffRel}, and ${specRel}. Inspect git status and git diff, then continue ONLY the unfinished work without repeating completed edits. Respect Frozen Files, run self-test, and report concisely.`;
    const initialFallbackSid = cls.category === 'CONTEXT_OVERFLOW' ? null : primarySessionId;
    let fallbackAttempt = await runAttempt(fallbackModel, initialFallbackSid, recoveryPath, fallbackInstruction);

    if (
      initialFallbackSid &&
      fallbackAttempt.classification.failed &&
      isSessionResumeError(fallbackAttempt.res.stdout, fallbackAttempt.res.stderr, fallbackAttempt.parsed.errors)
    ) {
      appendModelSwitchLog(taskDir, {
        state: FAILOVER_STATES.FALLBACK_ACTIVE,
        event: 'SESSION_RESUME_FALLBACK',
        from: fallbackModel,
        to: fallbackModel,
        category: 'SESSION_INCOMPATIBLE',
        reason: `Retrying ${shortModelName(fallbackModel)} without --session using recovery.md`,
      });
      fallbackAttempt = await runAttempt(fallbackModel, null, recoveryPath, fallbackInstruction);
    }

    fz = checkFrozenSafe(cwd, state.foundation_commit, state.frozen_files);
    if (!fz.ok) fail(`Audit error checking frozen files: ${fz.error}`, 1, { status: 'AUDIT_ERROR' });
    violations = fz.violations;
    if (violations.length > 0) {
      finalizeRun({
        attemptObj: fallbackAttempt,
        usedFallback: true,
        retryCount,
        failoverState: state.failover.state,
        failoverCategory: cls.category,
        failoverReason,
        recoveryFile,
        status: 'SCOPE_VIOLATION',
        exitCode: 3,
        violations,
      });
    }

    if (!fallbackAttempt.classification.failed) {
      const nextFailoverCount = cumulativeFailovers + 1;
      persistFailover({
        state: FAILOVER_STATES.RECOVERY_COMPLETE,
        active_model: fallbackModel,
        primary_status: 'FAILED',
        fallback_status: 'ACTIVE',
        retry_count: retryCount,
        failover_count: nextFailoverCount,
        last_category: cls.category,
        last_reason: failoverReason,
        last_switch_at: new Date().toISOString(),
        recovery_file: recoveryRel,
      });
      appendModelSwitchLog(taskDir, {
        state: FAILOVER_STATES.RECOVERY_COMPLETE,
        event: 'RECOVERY_COMPLETE',
        from: primaryModel,
        to: fallbackModel,
        category: cls.category,
        reason: `${failoverReason} -> completed`,
      });
      finalizeRun({
        attemptObj: fallbackAttempt,
        usedFallback: true,
        retryCount,
        failoverState: FAILOVER_STATES.RECOVERY_COMPLETE,
        failoverCategory: cls.category,
        failoverReason,
        recoveryFile,
        status: 'EXECUTED',
        exitCode: 0,
        violations,
        extraErrors: cls.warning ? [cls.warning] : [],
      });
    }

    // 8. Both DeepSeek and MiMo failed -> STOP_ESCALATION (exit 43)
    const fbReason = redactSecrets(fallbackAttempt.classification.reason || `exit ${fallbackAttempt.res.status}`);
    const stopEscalationReason = `${failoverReason}; fallback failed: ${fallbackAttempt.classification.category} (${fbReason})`;
    persistFailover({
      state: FAILOVER_STATES.STOP_ESCALATION,
      active_model: fallbackModel,
      primary_status: 'FAILED',
      fallback_status: 'FAILED',
      retry_count: retryCount,
      failover_count: cumulativeFailovers + 1,
      last_category: fallbackAttempt.classification.category,
      last_reason: stopEscalationReason,
      last_switch_at: new Date().toISOString(),
      recovery_file: recoveryRel,
    });
    appendModelSwitchLog(taskDir, {
      state: FAILOVER_STATES.STOP_ESCALATION,
      event: 'STOP_ESCALATION',
      from: fallbackModel,
      to: 'human',
      category: fallbackAttempt.classification.category,
      reason: stopEscalationReason,
    });

    finalizeRun({
      attemptObj: fallbackAttempt,
      usedFallback: true,
      retryCount,
      failoverState: FAILOVER_STATES.STOP_ESCALATION,
      failoverCategory: fallbackAttempt.classification.category,
      failoverReason: stopEscalationReason,
      recoveryFile,
      status: 'STOP_ESCALATION',
      exitCode: 43,
      violations,
      extraErrors: [stopEscalationReason],
    });
  } finally {
    releaseLock();
  }
}

async function cmdVerify(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const taskId = opts.task;
  const cmdStr = typeof opts.cmd === 'string' ? opts.cmd.trim() : '';
  if (!taskId) fail('Missing required flag --task <TASK-ID>');
  validateTaskId(taskId);
  if (!cmdStr) fail('Missing required flag --cmd "<verification command>"');

  const timeoutSec = opts['timeout-sec'] !== undefined ? Number(opts['timeout-sec']) : DEFAULT_TIMEOUT_SEC;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    fail(`Invalid --timeout-sec value: "${opts['timeout-sec']}". Must be a positive number.`, 1);
  }

  const stateFile = statePathOf(cwd, taskId);
  if (!fs.existsSync(stateFile)) fail(`Task not initialized: ${stateFile}`);
  // F-12: Acquire .lock BEFORE reading state.json.
  const releaseLock = acquireLock(cwd, taskId, 'verify');

  try {
    if (!fs.existsSync(stateFile)) fail(`Task not initialized: ${stateFile}`);
    const state = readJson(stateFile);
    assertBranchMatch(cwd, state);

    const iter = Math.max(1, state.iteration || 1);
    const iterDir = path.join(taskDirOf(cwd, taskId), `iter-${pad2(iter)}`);
    fs.mkdirSync(iterDir, { recursive: true });

    const res = await spawnShellCommand(cmdStr, cwd, timeoutSec);
    const logPath = path.join(iterDir, 'test.log');
    const combined = redactSecrets(
      res.stderr
        ? `${res.stdout}${res.stdout && !res.stdout.endsWith('\n') ? '\n' : ''}\n--- STDERR ---\n${res.stderr}\n`
        : res.stdout
    );
    fs.writeFileSync(logPath, combined || `(no output, exit_code=${res.status})\n`, 'utf8');

    const fz = checkFrozenSafe(cwd, state.foundation_commit, state.frozen_files);
    if (!fz.ok) fail(`Verification audit failed checking frozen files: ${fz.error}`, 1, { status: 'AUDIT_ERROR' });
    const violations = fz.violations;
    let ownershipViolations = [];
    const taskDir = taskDirOf(cwd, taskId);
    const ownershipFile = path.join(taskDir, 'ownership.json');
    if (state.execution_mode === 'swarm' && fs.existsSync(ownershipFile)) {
      const ownVal = validateOwnershipManifest(readJson(ownershipFile), state.frozen_files || []);
      if (!ownVal.ok) {
        fail('Verification blocked: ownership.json is invalid.', 3, { status: 'INVALID_OWNERSHIP', errors: ownVal.errors });
      }
      // F-21: Verify immutable ownership_sha256 before passing verify.
      const liveDigest = computeOwnershipDigest(ownVal.normalized);
      if (state.ownership_sha256 && state.ownership_sha256 !== liveDigest) {
        fail(
          'Verification blocked: ownership.json digest changed since init (immutable ownership violation).',
          3,
          { status: 'OWNERSHIP_MUTATED', expected_sha256: state.ownership_sha256, actual_sha256: liveDigest }
        );
      }
      const combinedAllow = ownVal.lanes.flatMap((aid) => ownVal.normalized[aid].editable_files);
      const audit = auditWorktreeChanges(cwd, state.foundation_commit, combinedAllow, state.frozen_files || []);
      const auditErr = auditErrorOf(audit);
      if (auditErr) {
        fail(`Verification blocked: audit error (${auditErr}).`, 1, { status: 'AUDIT_ERROR', audit_error: auditErr });
      }
      ownershipViolations = audit.ownership_violations;
    }
    const passed = !res.timedOut && res.status === 0 && violations.length === 0 && ownershipViolations.length === 0;
    const now = new Date().toISOString();

    state.last_verify = {
      iteration: iter,
      cmd: cmdStr,
      exit_code: res.status,
      timed_out: res.timedOut,
      passed,
      frozen_violations: violations,
      ownership_violations: ownershipViolations,
      log_file: logPath,
      at: now,
    };
    state.history.push({
      iteration: iter,
      event: 'VERIFY',
      cmd: cmdStr,
      exit_code: res.status,
      timed_out: res.timedOut,
      passed,
      frozen_violations: violations,
      ownership_violations: ownershipViolations,
      log_file: logPath,
      at: now,
    });
    state.updated_at = now;
    writeJsonAtomic(stateFile, state);

    const payload = {
      task_id: taskId,
      iteration: iter,
      cmd: cmdStr,
      passed,
      exit_code: res.status,
      timed_out: res.timedOut,
      frozen_violations: violations,
      ownership_violations: ownershipViolations,
      log_file: logPath,
    };

    if (passed) out(payload, 0);
    const failCode = res.timedOut
      ? 124
      : (violations.length > 0 || ownershipViolations.length > 0)
        ? 3
        : (res.status > 0 ? res.status : 1);
    fail(
      res.timedOut
        ? `Verification timed out after ${timeoutSec}s`
        : violations.length > 0
          ? `Verification blocked: frozen files were modified/added (${violations.join(', ')})`
          : ownershipViolations.length > 0
            ? `Verification blocked: files modified outside ownership manifest (${ownershipViolations.join(', ')})`
            : `Verification failed with exit code ${res.status}`,
      failCode,
      payload
    );
  } finally {
    releaseLock();
  }
}

async function cmdPlanCheck(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const taskId = opts.task;
  if (!taskId) fail('Missing required flag --task <TASK-ID>');
  validateTaskId(taskId);
  const res = evaluatePlanQuality(cwd, taskId, opts);
  if (res.ok) out(res, 0);
  fail('Plan quality check failed: Phase 1A blueprint or artifacts are incomplete.', 1, {
    status: 'INCOMPLETE_PLAN',
    ...res,
  });
}

async function cmdEnrich(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const taskId = opts.task || null;
  if (taskId) validateTaskId(taskId);
  const entryFiles = typeof opts['entry-files'] === 'string'
    ? opts['entry-files'].split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const docFiles = typeof opts['doc-files'] === 'string'
    ? opts['doc-files'].split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const res = await enrichTaskContext({
    cwd,
    entryFiles,
    docFiles,
    objective: typeof opts.objective === 'string' ? opts.objective : '',
    host: opts['ollama-host'] || null,
    model: opts['ollama-model'] || null,
    maxRetries: 1,
    onProgress: ({ progress, total, message }) => {
      process.stderr.write(`[enrich ${progress}/${total}] ${message}\n`);
    },
  });
  if (!res.ok) {
    fail(res.error || 'Context enricher (qwen3:4b-instruct) failed after 1x retry.', 128, res);
  }
  let briefingFile = null;
  if (taskId) {
    const taskDir = taskDirOf(cwd, taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    briefingFile = path.join(taskDir, 'context-briefing.md');
    const header = [
      `# CONTEXT_BRIEFING (${taskId})`,
      '',
      `- **Enricher Model:** \`${res.model}\` (${res.host})`,
      `- **Attempts:** ${res.attempts}`,
      `- **Files Read:** ${res.files_read.map((f) => `\`${f.path}\``).join(', ')}`,
      '',
    ].join('\n');
    fs.writeFileSync(briefingFile, header + res.briefing + '\n', 'utf8');
  }
  out({ ...res, briefing_file: briefingFile }, 0);
}

function cmdApprovePlan(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const taskId = opts.task;
  if (!taskId) fail('Missing required flag --task <TASK-ID>');
  validateTaskId(taskId);
  const stateFile = statePathOf(cwd, taskId);
  if (!fs.existsSync(stateFile)) fail(`Task not initialized: ${stateFile}`);
  const releaseLock = acquireLock(cwd, taskId, 'approve-plan');
  try {
    const state = readJson(stateFile);
    const now = new Date().toISOString();
    if (opts['max-cost-usd'] !== undefined) {
      const cap = Number(opts['max-cost-usd']);
      if (!Number.isFinite(cap) || cap <= 0) fail(`Invalid --max-cost-usd: "${opts['max-cost-usd']}"`, 1);
      state.budget = { ...(state.budget || { spent_usd: 0 }), max_cost_usd: cap };
    }
    state.plan_approval = {
      approved: true,
      by: String(opts['approved-by'] || 'USER'),
      budget_note: opts['budget-note'] ? String(opts['budget-note']) : null,
      at: now,
    };
    state.history.push({
      iteration: state.iteration,
      event: 'PLAN_APPROVED',
      by: state.plan_approval.by,
      budget_note: state.plan_approval.budget_note,
      at: now,
    });
    state.updated_at = now;
    writeJsonAtomic(stateFile, state);
    out({ task_id: taskId, plan_approval: state.plan_approval, budget: state.budget || null }, 0);
  } finally {
    releaseLock();
  }
}

function cmdAuditCheck(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const taskId = opts.task;
  if (!taskId) fail('Missing required flag --task <TASK-ID>');
  validateTaskId(taskId);
  const stateFile = statePathOf(cwd, taskId);
  if (!fs.existsSync(stateFile)) fail(`Task not initialized: ${stateFile}`);
  const releaseLock = acquireLock(cwd, taskId, 'audit-check');
  try {
    const state = readJson(stateFile);
    const taskDir = taskDirOf(cwd, taskId);
    const iter = Math.max(1, Number(state.iteration || 1));
    const iterDir = path.join(taskDir, `iter-${pad2(iter)}`);
    const maxRounds = Number(state.max_audit_rounds || DEFAULT_MAX_AUDIT_ROUNDS);
    const currentRounds = Number(state.audit_iteration) === iter ? Number(state.audit_rounds || 0) : 0;

    const issues = [];
    const testLog = path.join(iterDir, 'test.log');
    if (!fs.existsSync(testLog) || fs.statSync(testLog).size === 0) {
      issues.push(`Missing or empty test.log for iter-${pad2(iter)}`);
    }
    if (!state.last_verify || Number(state.last_verify.iteration) !== iter) {
      issues.push(`Independent verify has not run for iter-${pad2(iter)}`);
    }
    const reportPath = path.join(iterDir, 'audit-report.md');
    if (!fs.existsSync(reportPath) || fs.statSync(reportPath).size === 0) {
      issues.push(`Missing or empty audit-report.md for iter-${pad2(iter)}`);
    }
    const findingsPath = path.join(iterDir, 'findings.md');
    if (!fs.existsSync(findingsPath) || fs.statSync(findingsPath).size === 0) {
      issues.push(`Missing or empty findings.md for iter-${pad2(iter)}`);
    } else {
      const fParsed = parseFindingsMarkdownWithMeta(fs.readFileSync(findingsPath, 'utf8'));
      if (!fParsed.ok) {
        const parseErrs = fParsed.errors?.length ? fParsed.errors : (fParsed.format_errors || ['Malformed findings.md']);
        for (const pe of parseErrs) issues.push(`findings.md format error: ${pe}`);
      }
      const openIds = Array.from(fParsed.findings.values())
        .filter((f) => {
          const st = String(f.status || '').toUpperCase();
          return !st || !CLOSED_FINDING_STATUSES.has(st);
        })
        .map((f) => f.id);
      if (openIds.length > 0) {
        const ev = validateFindingEvidence(findingsPath, openIds, { repoCwd: cwd });
        if (!ev.ok) {
          for (const bad of ev.invalid) issues.push(`Finding ${bad.id}: ${bad.reason}`);
        }
      }
    }

    const now = new Date().toISOString();
    state.audit_iteration = iter;
    if (issues.length === 0) {
      state.audit_rounds = currentRounds + 1;
      state.audit_valid = true;
      state.updated_at = now;
      writeJsonAtomic(stateFile, state);
      out({ ok: true, task_id: taskId, iteration: iter, status: 'AUDIT_VALID', audit_rounds: state.audit_rounds, max_audit_rounds: maxRounds }, 0);
    }

    const nextRounds = currentRounds + 1;
    state.audit_rounds = nextRounds;
    state.audit_valid = false;
    if (nextRounds >= maxRounds) {
      state.status = 'REJECT';
      state.last_error = `Audit invalid after ${nextRounds} round(s): ${issues.join('; ')}`;
      state.history.push({ iteration: iter, event: 'AUDIT_REJECTED', audit_rounds: nextRounds, issues, at: now });
      state.updated_at = now;
      writeJsonAtomic(stateFile, state);
      fail('Audit still invalid after retry round — escalating as REJECT.', 1, {
        status: 'AUDIT_INVALID_EXHAUSTED',
        decision: 'REJECT',
        action: 'ESCALATE_TO_USER',
        audit_rounds: nextRounds,
        max_audit_rounds: maxRounds,
        issues,
      });
    }
    state.updated_at = now;
    writeJsonAtomic(stateFile, state);
    fail('Audit artifacts invalid — run one more audit round in Phase 3A.', 1, {
      status: 'AUDIT_INVALID_RETRY',
      next_action: 'RETRY_AUDIT_3A',
      audit_rounds: nextRounds,
      max_audit_rounds: maxRounds,
      issues,
    });
  } finally {
    releaseLock();
  }
}

async function cmdEvalUpdate(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const taskId = opts.task;
  const rawDecision = String(opts.decision || '').toUpperCase();
  if (!taskId) fail('Missing required flag --task <TASK-ID>');
  validateTaskId(taskId);
  if (!['PASS', 'REWORK', 'REPLAN', 'L2', 'REJECT'].includes(rawDecision)) {
    fail('Invalid --decision. Use PASS, REWORK, REPLAN (alias: L2), or REJECT.');
  }
  const decision = rawDecision === 'L2' ? 'REPLAN' : rawDecision;

  const stateFile = statePathOf(cwd, taskId);
  if (!fs.existsSync(stateFile)) fail(`Task not initialized: ${stateFile}`);
  const releaseLock = acquireLock(cwd, taskId, 'eval-update');
  try {
  const state = readJson(stateFile);
  const taskDir = taskDirOf(cwd, taskId);

  const openFindings = typeof opts['open-findings'] === 'string' && opts['open-findings'].trim()
    ? opts['open-findings'].split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const bypassedGuards = [];
  if (opts['force-pass']) bypassedGuards.push('force-pass');
  if (opts['force-override']) bypassedGuards.push('force-override');
  if (opts['allow-unverified-findings']) bypassedGuards.push('allow-unverified-findings');
  if (opts['allow-imbalanced']) bypassedGuards.push('allow-imbalanced');
  if (bypassedGuards.length > 0) {
    addBypassedGuards(state, bypassedGuards);
  }

  if (decision === 'PASS' && !opts['force-pass']) {
    const fz = checkFrozenSafe(cwd, state.foundation_commit, state.frozen_files);
    if (!fz.ok) fail(`Cannot mark PASS: audit error checking frozen files (${fz.error}).`, 1, { status: 'AUDIT_ERROR' });
    const violations = fz.violations;
    if (violations.length > 0) {
      fail('Cannot mark PASS: frozen files were modified/added.', 3, {
        status: 'SCOPE_VIOLATION',
        frozen_violations: violations,
      });
    }
    const iter = Math.max(1, state.iteration || 1);
    if (state.execution_mode === 'swarm') {
      // F-05: Require integration.passed AND matching iteration.
      if (!state.integration || !state.integration.passed || Number(state.integration.iteration) !== iter) {
        fail('Cannot mark PASS in swarm mode: Integration Gate has not passed for the current iteration.', 1, {
          status: 'INTEGRATION_NOT_PASSED',
          expected_iteration: iter,
          integration: state.integration || null,
        });
      }
      const ownPath = path.join(taskDir, 'ownership.json');
      if (fs.existsSync(ownPath)) {
        const ownVal = validateOwnershipManifest(readJson(ownPath), state.frozen_files || []);
        if (!ownVal.ok) {
          fail('Cannot mark PASS: ownership.json is invalid.', 3, { status: 'INVALID_OWNERSHIP', errors: ownVal.errors });
        }
        // F-21: Verify immutable ownership_sha256 on PASS.
        const liveDigest = computeOwnershipDigest(ownVal.normalized);
        if (state.ownership_sha256 && state.ownership_sha256 !== liveDigest) {
          fail('Cannot mark PASS: ownership.json digest changed since init (immutable ownership violation).', 3, {
            status: 'OWNERSHIP_MUTATED',
            expected_sha256: state.ownership_sha256,
            actual_sha256: liveDigest,
          });
        }
        const combinedAllow = ownVal.lanes.flatMap((aid) => ownVal.normalized[aid].editable_files);
        const audit = auditWorktreeChanges(cwd, state.foundation_commit, combinedAllow, state.frozen_files || []);
        const auditErr = auditErrorOf(audit);
        if (auditErr) {
          fail(`Cannot mark PASS: audit error (${auditErr}).`, 1, { status: 'AUDIT_ERROR', audit_error: auditErr });
        }
        if (audit.ownership_violations.length > 0) {
          fail('Cannot mark PASS: ownership violations detected.', 3, {
            status: 'OWNERSHIP_VIOLATION',
            ownership_violations: audit.ownership_violations,
          });
        }
      }
    }
    const findingsPathForPass = path.join(taskDir, `iter-${pad2(iter)}`, 'findings.md');
    let findingsMapForPass = new Map();
    if (fs.existsSync(findingsPathForPass)) {
      const fParsed = parseFindingsMarkdownWithMeta(fs.readFileSync(findingsPathForPass, 'utf8'));
      if (!fParsed.ok) {
        fail('Cannot mark PASS: findings.md is malformed.', 1, {
          status: 'INVALID_FINDINGS',
          errors: fParsed.errors?.length ? fParsed.errors : fParsed.format_errors,
        });
      }
      findingsMapForPass = fParsed.findings;
    }
    const blockingFindings = [];
    const minorFindings = [];
    const isBlockingEntry = (f) => {
      if (!f) return true; // Unknown ID listed in --open-findings blocks PASS.
      const sev = String(f.severity || '').toUpperCase().trim();
      const st = String(f.status || '').toUpperCase().trim();
      if (st && CLOSED_FINDING_STATUSES.has(st)) return false;
      if (HARD_BLOCKING_STATUSES.has(st)) return true;
      if (!sev) return true; // F-06: Missing/empty severity on non-closed finding blocks PASS.
      if (sev === 'MINOR' || sev === 'INFO' || sev === 'LOW') return false;
      return true;
    };
    for (const id of openFindings) {
      const f = findingsMapForPass.get(id.toUpperCase());
      if (f && !isBlockingEntry(f)) minorFindings.push(id);
      else blockingFindings.push(id);
    }
    for (const f of findingsMapForPass.values()) {
      if (isBlockingEntry(f) && !blockingFindings.some((b) => b.toUpperCase() === f.id.toUpperCase())) {
        blockingFindings.push(f.id);
      }
    }
    if (blockingFindings.length > 0) {
      fail('Cannot mark PASS while critical/major/unspecified/reopened open findings remain.', 1, {
        status: 'OPEN_FINDINGS',
        open_findings: blockingFindings,
        minor_findings: minorFindings,
      });
    }
    const expectedLog = path.join(taskDir, `iter-${pad2(iter)}`, 'test.log');
    if (!fs.existsSync(expectedLog) || fs.statSync(expectedLog).size === 0) {
      fail(
        `Cannot mark PASS: missing independent verification log ${expectedLog}. Run 'opencode_runner.mjs verify' first.`,
        1,
        { status: 'MISSING_EVIDENCE', expected_log: expectedLog }
      );
    }
    if (!state.last_verify || Number(state.last_verify.iteration) !== iter) {
      fail(
        `Cannot mark PASS: independent verification has not run for iteration ${iter}. Run 'opencode_runner.mjs verify' first.`,
        1,
        { status: 'VERIFY_REQUIRED', iteration: iter, last_verify: state.last_verify || null }
      );
    }
    if (!state.last_verify.passed) {
      fail(
        `Cannot mark PASS: last independent verify for iteration ${iter} did not pass (exit_code=${state.last_verify.exit_code}).`,
        1,
        { status: 'VERIFY_FAILED', last_verify: state.last_verify }
      );
    }
    if (state.execution_mode === 'swarm') {
      const auditReportPath = path.join(taskDir, `iter-${pad2(iter)}`, 'audit-report.md');
      if (!fs.existsSync(auditReportPath) || fs.statSync(auditReportPath).size === 0) {
        fail(
          `Cannot mark PASS: missing independent audit report ${auditReportPath}. Complete Phase 3A audit first.`,
          1,
          { status: 'MISSING_AUDIT_REPORT', expected_report: auditReportPath }
        );
      }
      if (state.audit_valid !== true || Number(state.audit_iteration) !== iter) {
        fail(
          `Cannot mark PASS: audit-check has not passed for iteration ${iter}. Run 'opencode_runner.mjs audit-check' first.`,
          1,
          { status: 'AUDIT_CHECK_REQUIRED', iteration: iter, audit_valid: Boolean(state.audit_valid), audit_iteration: state.audit_iteration || 0 }
        );
      }
    }
  }

  const prevSet = new Set((state.open_findings || []).map((f) => String(f).toUpperCase()));
  const repeatedFindings = openFindings.filter((f) => prevSet.has(f.toUpperCase()));
  let verifiedFindings = [];

  if (decision === 'REWORK') {
    const maxRework = Number(state.max_rework || DEFAULT_MAX_REWORK);
    const currentRework = Number(state.rework_count || 0);
    if (currentRework >= maxRework && !opts['force-override']) {
      const now = new Date().toISOString();
      state.status = 'MAX_REWORK_REACHED';
      state.open_findings = openFindings;
      state.last_error = `Max rework limit (${maxRework}) reached after rework #${currentRework}; direct user escalation required.`;
      state.history.push({
        iteration: state.iteration,
        event: 'EVAL_BLOCKED',
        decision: 'MAX_REWORK_REACHED',
        open_findings: openFindings,
        note: opts.note || 'Max rework limit reached — escalate directly to user.',
        at: now,
      });
      state.updated_at = now;
      writeJsonAtomic(stateFile, state);
      fail(
        `Max rework limit (${maxRework}) already reached after rework #${currentRework} for ${taskId}. STOP and escalate directly to user (choose L2 replan, REJECT, or --force-override with user approval).`,
        2,
        {
          task_id: taskId,
          iteration: state.iteration,
          status: 'MAX_REWORK_REACHED',
          escalation_required: true,
          action: 'ESCALATE_TO_USER',
          rework_count: currentRework,
          max_rework: maxRework,
          open_findings: openFindings,
        }
      );
    }

    if (!opts['allow-unverified-findings']) {
      if (openFindings.length === 0) {
        fail(
          'Cannot mark REWORK without at least one finding ID in --open-findings (evidence required so rework is not triggered by guesswork).',
          1,
          { status: 'MISSING_FINDINGS', hint: 'Pass --open-findings "F-01,..." backed by iter-XX/findings.md.' }
        );
      }
      const iter = Math.max(1, state.iteration || 1);
      const findingsPath = opts['findings-file']
        ? path.resolve(opts['findings-file'])
        : path.join(taskDir, `iter-${pad2(iter)}`, 'findings.md');
      const evCheck = validateFindingEvidence(findingsPath, openFindings, { repoCwd: cwd });
      if (!evCheck.ok) {
        fail(
          `Cannot mark REWORK: findings lack concrete file:line location or reproducible evidence in ${findingsPath}. Rework must not be triggered by guesswork.`,
          1,
          {
            status: 'UNVERIFIED_FINDING_EVIDENCE',
            findings_file: findingsPath,
            invalid_findings: evCheck.invalid,
          }
        );
      }
      verifiedFindings = evCheck.verified;
    }
  }

  state.previous_open_findings = state.open_findings || [];
  state.open_findings = openFindings;
  state.status = decision;
  if (decision === 'PASS') {
    state.awaiting_human_approval = true;
    state.final_decision_owner = 'USER';
  } else {
    state.awaiting_human_approval = false;
  }

  let isSingleLaneEval = state.lane_mode === 'single';
  let updatedActiveModels = null;
  let reworkTargets = isSingleLaneEval ? ['agent-01'] : ['agent-01', 'agent-02'];
  if (decision === 'REWORK') {
    state.rework_count = (state.rework_count || 0) + 1;
    // F-05: Invalidate prior iteration integration pass immediately on REWORK.
    if (state.execution_mode === 'swarm') {
      state.integration = null;
      const agentsArg = String(opts.agents || 'all').trim().toLowerCase();
      const targets = agentsArg === 'all'
        ? (isSingleLaneEval ? ['agent-01'] : ['agent-01', 'agent-02'])
        : agentsArg.split(',').map((s) => s.trim()).filter((s) => (isSingleLaneEval ? s === 'agent-01' : (s === 'agent-01' || s === 'agent-02')));
      reworkTargets = targets.length > 0 ? targets : (isSingleLaneEval ? ['agent-01'] : ['agent-01', 'agent-02']);
      const keepActiveModel = Boolean(opts['keep-active-model']);
      const cooldownSec = opts['primary-cooldown-sec'] !== undefined
        ? Number(opts['primary-cooldown-sec'])
        : DEFAULT_PRIMARY_COOLDOWN_SEC;
      if (!Number.isFinite(cooldownSec) || cooldownSec < 0) {
        fail(`Invalid --primary-cooldown-sec value: "${opts['primary-cooldown-sec']}". Must be a non-negative number.`, 1);
      }
      const updatedReg = await resetModelsForNewIteration(
        taskDir,
        reworkTargets,
        null,
        { keepActiveModel, cooldownMs: cooldownSec * 1000 }
      );
      if (updatedReg?.agents) {
        updatedActiveModels = isSingleLaneEval
          ? { 'agent-01': updatedReg.agents['agent-01']?.active_model || null }
          : {
              'agent-01': updatedReg.agents['agent-01']?.active_model || null,
              'agent-02': updatedReg.agents['agent-02']?.active_model || null,
            };
      }
    }
  } else if (decision === 'REPLAN') {
    const maxReplan = Number(state.max_replan || DEFAULT_MAX_REPLAN);
    const currentReplan = Number(state.replan_count || 0);
    if (currentReplan >= maxReplan && !opts['force-override']) {
      const now = new Date().toISOString();
      state.status = 'MAX_REPLAN_REACHED';
      state.last_error = `Max replan limit (${maxReplan}) reached after replan #${currentReplan}; direct user escalation required.`;
      state.history.push({
        iteration: state.iteration,
        event: 'EVAL_BLOCKED',
        decision: 'MAX_REPLAN_REACHED',
        note: opts.note || 'Max replan limit reached — escalate directly to user.',
        at: now,
      });
      state.updated_at = now;
      writeJsonAtomic(stateFile, state);
      fail(
        `Max replan limit (${maxReplan}) already reached for ${taskId}. STOP and escalate directly to user.`,
        2,
        {
          task_id: taskId,
          iteration: state.iteration,
          status: 'MAX_REPLAN_REACHED',
          escalation_required: true,
          action: 'ESCALATE_TO_USER',
          replan_count: currentReplan,
          max_replan: maxReplan,
          rework_count: state.rework_count || 0,
        }
      );
    }

    // F-17: Validate updated ownership.json, workload, and re-init model-registry.json BEFORE mutating state or cleaning worktrees.
    let replanOwnVal = null;
    let replanWorkload = null;
    let replanRegistry = null;
    if (state.execution_mode === 'swarm') {
      const ownPath = path.join(taskDir, 'ownership.json');
      if (fs.existsSync(ownPath)) {
        replanOwnVal = validateOwnershipManifest(readJson(ownPath), state.frozen_files || []);
        if (!replanOwnVal.ok) {
          fail('Cannot REPLAN: updated ownership.json is invalid.', 1, {
            status: 'INVALID_OWNERSHIP',
            errors: replanOwnVal.errors,
          });
        }
        replanWorkload = evaluateSwarmWorkload(cwd, taskDir, replanOwnVal.normalized, {
          allowImbalanced: Boolean(opts['allow-imbalanced']),
        });
        if (replanWorkload.blocked) {
          fail('Cannot REPLAN: updated swarm workload validation failed.', 1, {
            status: replanWorkload.status,
            workload: replanWorkload,
          });
        }
        const opencodePath = resolveOpenCodeBinary();
        if (!opencodePath) {
          fail('`opencode` CLI not found. Cannot re-initialize model-registry.json during REPLAN.', 127);
        }
        const modelsRes = await spawnBinary(opencodePath, ['models'], cwd, 20);
        if (modelsRes.status !== 0) {
          fail('Failed to query `opencode models` during REPLAN.', 1, {
            status: 'MODELS_QUERY_FAILED',
            stderr: redactSecrets((modelsRes.stderr || modelsRes.stdout || '').slice(0, 500)),
          });
        }
        const liveModels = modelsRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const isSingle = replanOwnVal.mode === 'single';
        const regInit = initModelRegistry(taskDir, {
          primaries: isSingle
            ? { 'agent-01': replanOwnVal.normalized['agent-01'].primary_model }
            : {
                'agent-01': replanOwnVal.normalized['agent-01'].primary_model,
                'agent-02': replanOwnVal.normalized['agent-02'].primary_model,
              },
          availableModelsList: liveModels,
          singleLane: isSingle,
        });
        if (!regInit.ok) {
          fail(regInit.message || 'Insufficient models to re-initialize swarm registry during REPLAN.', 1, {
            status: regInit.error,
            resolved: regInit.resolved,
          });
        }
        replanRegistry = regInit.registry;
      }
    }

    state.session_id = null; // Force clean OpenCode session after REPLAN/foundation fix
    // v3.5.0: rework_count is counted per TASK and NEVER reset on REPLAN!
    state.replan_count = currentReplan + 1;
    state.audit_rounds = 0;
    state.audit_valid = false;
    state.plan_approval = null;
    const head = runGit(cwd, ['rev-parse', 'HEAD']);
    if (opts['update-baseline'] && head.ok) {
      state.foundation_commit = head.stdout;
      if (opts.tag) {
        const tagName = String(opts.tag);
        runGit(cwd, ['tag', '-f', tagName]);
        state.foundation_tag = tagName;
      }
    }
    if (state.execution_mode === 'swarm') {
      cleanupTaskWorktrees(cwd, taskDir, taskId, { deleteBranches: false });
      if (replanOwnVal && replanRegistry) {
        isSingleLaneEval = replanOwnVal.mode === 'single';
        state.lane_mode = replanOwnVal.mode;
        state.execution_profile = replanOwnVal.execution_profile || 'full-swarm';
        state.phase1b_core_files = replanOwnVal.phase1b_core_files || [];
        state.ownership_sha256 = computeOwnershipDigest(replanOwnVal.normalized);
        state.workload = replanWorkload;
        for (const agentId of replanOwnVal.lanes) {
          fs.mkdirSync(path.join(taskDir, agentId), { recursive: true });
          const aState = createInitialAgentState(
            taskId,
            agentId,
            replanRegistry.agents[agentId].active_model,
            replanOwnVal.normalized[agentId].editable_files,
            state.foundation_commit
          );
          aState.primary_model = replanRegistry.agents[agentId].primary_model;
          aState.used_fallback = replanRegistry.agents[agentId].used_fallback;
          writeJsonAtomic(path.join(taskDir, agentId, 'state.json'), aState);
        }
      }
      state.integration = null;
    }
  }

  state.history.push({
    iteration: state.iteration,
    event: 'EVAL',
    decision,
    open_findings: openFindings,
    repeated_findings: repeatedFindings,
    ...(bypassedGuards.length > 0 ? { bypassed_guards: bypassedGuards } : {}),
    note: opts.note || null,
    at: new Date().toISOString(),
  });
  state.updated_at = new Date().toISOString();
  writeJsonAtomic(stateFile, state);

  out({
    task_id: taskId,
    iteration: state.iteration,
    decision,
    rework_count: state.rework_count,
    max_rework: state.max_rework,
    replan_count: state.replan_count || 0,
    max_replan: state.max_replan || DEFAULT_MAX_REPLAN,
    swarm_runs: state.swarm_runs || 0,
    max_swarm_runs: state.max_swarm_runs || DEFAULT_MAX_SWARM_RUNS,
    session_id_cleared: decision === 'REPLAN',
    open_findings: openFindings,
    repeated_findings: repeatedFindings,
    suggest_replan: decision === 'REWORK' && repeatedFindings.length > 0,
    suggest_l2: decision === 'REWORK' && repeatedFindings.length > 0,
    max_rework_reached: false,
    last_rework_attempt: decision === 'REWORK' && state.rework_count >= state.max_rework,
    next_rework_escalates: decision === 'REWORK' && state.rework_count >= state.max_rework,
    escalation_required: false,
    ...(decision === 'PASS' ? { human_approval_required: true, final_decision_owner: 'USER' } : {}),
    ...(decision === 'REWORK' ? {
      verified_findings: verifiedFindings,
      recommended_next_cmd: `run --cwd "${cwd}" --task ${taskId} --agents ${reworkTargets.join(',')}`,
    } : {}),
    ...(updatedActiveModels ? { active_models: updatedActiveModels } : {}),
  });
  } finally {
    releaseLock();
  }
}

function cmdStatus(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const taskId = opts.task;
  if (!taskId) fail('Missing required flag --task <TASK-ID>');
  validateTaskId(taskId);
  const stateFile = statePathOf(cwd, taskId);
  if (!fs.existsSync(stateFile)) fail(`Task not initialized: ${stateFile}`);
  out({ state: readJson(stateFile) });
}

function cmdCleanupWorktrees(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const taskId = opts.task;
  if (!taskId) fail('Missing required flag --task <TASK-ID>');
  validateTaskId(taskId);
  const taskDir = taskDirOf(cwd, taskId);
  const releaseLock = fs.existsSync(taskDir) ? acquireLock(cwd, taskId, 'cleanup-worktrees') : () => {};
  try {
    const res = cleanupTaskWorktrees(cwd, taskDir, taskId, { deleteBranches: Boolean(opts['delete-branches']) });
    if (res.ok === false) {
      fail('One or more worktrees failed to clean up.', 1, { task_id: taskId, ...res });
    }
    out({ task_id: taskId, ...res });
  } finally {
    releaseLock();
  }
}

function cmdHelp() {
  process.stdout.write([
    `Usage: node opencode_runner.mjs <command> [flags]  (v${VERSION})`,
    '',
    'Environment:',
    '  OPENCODE_BIN            Optional explicit path to the OpenCode CLI binary (overrides auto-detection).',
    '  OCR_BIN                 Optional explicit path to the `ocr` CLI binary for Phase 3A delegate-only checks.',
    '  PAKAI_INDEX             Optional explicit path to `/pakai` library INDEX.md (Sistem pack, decoupled, lazy-loaded).',
    '  DUO_SKIP_OLLAMA_UNLOAD  Set to 1 to skip unloading local Ollama before Phase 2 swarm spawn.',
    '',
    'Commands:',
    '  doctor            [--cwd <dir>] [--ollama-host <url>] [--ollama-model <name>] [--skip-ollama]',
    '  enrich            --cwd <dir> [--task <id>] --entry-files "a,b" [--doc-files "c,d"] [--objective "..."] [--ollama-host <url>] [--ollama-model <name>]',
    '  approve-plan      --cwd <dir> --task <id> [--approved-by USER] [--budget-note "..."] [--max-cost-usd <N>]',
    '  init              --cwd <dir> --task <id> [--ownership <ownership.json (default \"mode\":\"dual\", \"execution_profile\":\"core-first\" + \"phase1b_core_files\"; opt-out \"full-swarm\" | \"mode\":\"single\")>] [--interfaces <interfaces.md>] [--baseline-cmd "<cmd>"] [--model <id>] [--fallback-model <id>|none] [--no-fallback] [--max-rework 3] [--max-replan 3] [--max-swarm-runs 7] [--max-repair-per-batch 3] [--max-model-switch-per-batch 3] [--max-cost-usd <N>] [--require-plan-approval] [--max-files-per-lane 8] [--max-loc-per-lane 2500] [--allow-imbalanced] [--strict-plan] [--tag <git-tag>] [--frozen-files "a,b" (exact file paths only)] [--allow-no-commit] [--overwrite]',
    '  plan-check        --cwd <dir> --task <id> [--allow-imbalanced]',
    '  run               --cwd <dir> --task <id> [--agents all|agent-01|agent-02] [--batch-mode auto|halves|off] [--batches-per-lane <N>] [--max-files-per-batch <N>] [--max-repair-per-batch 3] [--max-model-switch-per-batch 3] [--require-plan-check] [--require-plan-approval] [--no-syntax-check] [--no-cross-lane-check] [--resume] [--integration-cmd "<cmd>"] [--lane-cmd-a1 "<cmd>"] [--lane-cmd-a2 "<cmd>"] [--stall-timeout-sec 150] [--spent-usd <N>] [--no-link-deps] [--allow-no-change] [--skip-ollama] [--ollama-host <url>] [--ollama-model <name>] [--prompt-file <path>] [--mode new|continue] [--model <id>] [--fallback-model <id>|none] [--no-fallback] [--timeout-sec <sec|adaptive 300/360 in swarm>] [--retry-delay-ms 3000] [--force-override]',
    '  verify            --cwd <dir> --task <id> --cmd "<command>" [--timeout-sec 360]',
    '  audit-check       --cwd <dir> --task <id>',
    '  eval-update       --cwd <dir> --task <id> --decision PASS|REWORK|REPLAN|L2|REJECT [--agents all|agent-01|agent-02] [--keep-active-model] [--primary-cooldown-sec 600] [--open-findings F-01,F-02] [--findings-file <path>] [--allow-unverified-findings] [--allow-imbalanced] [--note "..."] [--update-baseline] [--tag <git-tag>] [--force-pass] [--force-override]',
    '  cleanup-worktrees --cwd <dir> --task <id> [--delete-branches]',
    '  status            --cwd <dir> --task <id>',
    '',
    'Exit Codes:',
    '  0   Success',
    '  1   Validation, incomplete output, repair exhausted, or gate failure',
    '  2   LIMIT_REACHED (rework #3, replan #3, swarm_runs #7, or budget exhausted — STOP and escalate to user)',
    '  3   SCOPE_VIOLATION / OWNERSHIP_VIOLATION (frozen or unauthorized file touched)',
    '  4   BRANCH_MISMATCH (current git branch differs from initialized branch)',
    '  5   LOCKED (per-agent or coordinator lock held by another active process)',
    '  6   INTEGRATION_CONFLICT (overlapping patch or conflict — no silent overwrite)',
    '  42  RATE_LIMITED (FreeUsageLimitError / HTTP 429)',
    '  43  STOP_ESCALATION (queue exhausted, model_switch limit reached, or global auth failure)',
    '  124 TIMEOUT',
    '  127 Missing dependency (opencode / git / Ollama qwen3:4b-instruct / MCP / insufficient dual-lane models)',
    '  128 ENRICHER_FAILED (qwen3:4b-instruct failed after 1x retry — ask user retry | cancel)',
  ].join('\n') + '\n');
}

process.on('unhandledRejection', (err) => {
  const msg = redactSecrets(err?.message || String(err));
  process.stdout.write(JSON.stringify({ ok: false, error: msg }, null, 2) + '\n');
  process.exit(1);
});

try {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (cmd === 'doctor') await cmdDoctor(opts);
  else if (cmd === 'enrich') await cmdEnrich(opts);
  else if (cmd === 'approve-plan') cmdApprovePlan(opts);
  else if (cmd === 'init') await cmdInit(opts);
  else if (cmd === 'plan-check') await cmdPlanCheck(opts);
  else if (cmd === 'run') await cmdRun(opts);
  else if (cmd === 'verify') await cmdVerify(opts);
  else if (cmd === 'audit-check') cmdAuditCheck(opts);
  else if (cmd === 'eval-update') await cmdEvalUpdate(opts);
  else if (cmd === 'cleanup-worktrees') cmdCleanupWorktrees(opts);
  else if (cmd === 'status') cmdStatus(opts);
  else cmdHelp();
} catch (err) {
  if (err instanceof CliExit) {
    process.stdout.write(JSON.stringify(err.payload, null, 2) + '\n');
    process.exit(err.exitCode);
  }
  const msg = redactSecrets(err?.message || String(err));
  process.stdout.write(JSON.stringify({ ok: false, error: msg }, null, 2) + '\n');
  process.exit(1);
}
