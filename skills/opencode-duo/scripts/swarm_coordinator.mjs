/**
 * swarm_coordinator.mjs — Restricted Parallel Swarm coordinator for opencode-duo v3.6.0.
 * Runs Agent 01 (DeepSeek) and Agent 02 (Muse Ember 1.1) concurrently in isolated Git worktrees anchored
 * to the same baseline SHA, with immutable exact-file ownership, per-agent locks, per-batch
 * commit checkpoints, bounded repair (3/batch & lane test), bounded model_switch (3/batch),
 * smart timeout preservation, active-tool soft grace (+60s), live 15s heartbeat, fail-fast
 * shared free-quota handling, shared 9-model atomic fallback queue, and Integration Gate.
 * Zero runtime dependencies.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  FAILOVER_STATES,
  appendModelSwitchLog,
  buildRecoveryMarkdown,
  classifyAttemptFailure,
  extractExecProgress,
  extractRetryAfterMs,
  extractUsageCostUsd,
  isSessionResumeError,
  redactSecrets,
  validateCompletionContract,
} from './failover_controller.mjs';
import {
  markSharedFreeModelsCooldown,
  readModelRegistry,
  reserveNextFallbackModel,
} from './fallback_queue.mjs';
import { runIntegrationGate } from './integration_gate.mjs';
import {
  applyWorktreeWriteProtection,
  assertSafeChildPath,
  auditWorktreeChanges,
  buildBalancedBatches,
  computeOwnershipDigest,
  detectCrossLaneImports,
  runFastSyntaxCheck,
  validateOwnershipManifest,
} from './ownership_guard.mjs';
import { ensureAgentWorktree } from './worktree_manager.mjs';
import {
  acquireAtomicLock,
  buildCmdShimLine,
  isPidAlive,
  pad2,
  readJson,
  readJsonSafe,
  runGit,
  sleep,
  writeJsonAtomic,
} from './utils.mjs';

const IS_WIN = process.platform === 'win32';
const CASE_INSENSITIVE_FS = IS_WIN || process.platform === 'darwin';
const DEFAULT_MAX_FALLBACK_STEPS = 12;
const DEFAULT_MAX_REPAIR_PER_BATCH = 3;
const DEFAULT_MAX_MODEL_SWITCH_PER_BATCH = 3;
const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;
const CHECKPOINT_RESET_CATEGORIES = new Set(['TIMEOUT', 'STALL_TIMEOUT', 'MODEL_UNAVAILABLE']);

function normPathKey(p) {
  const s = String(p || '').replace(/\\/g, '/').normalize('NFC');
  return CASE_INSENSITIVE_FS ? s.toLowerCase() : s;
}

function auditErrorOf(audit) {
  if (!audit) return 'auditWorktreeChanges returned no result';
  if (audit.ok === false || audit.audit_error || audit.error) {
    return audit.audit_error || audit.error || (Array.isArray(audit.errors) && audit.errors.length > 0 ? audit.errors.join('; ') : 'Unknown audit error');
  }
  return null;
}

async function acquireScopedLock(lockPath, owner, label, maxWaitMs = 250) {
  const deadline = Date.now() + maxWaitMs;
  while (true) {
    // Use maxWaitMs: 0 on synchronous acquireAtomicLock so Promise.all lanes never block the event loop.
    const res = acquireAtomicLock(
      lockPath,
      { pid: process.pid, owner, label, started_at: new Date().toISOString() },
      { staleGraceMs: 5000, maxWaitMs: 0, pollMs: 40 }
    );
    if (res.acquired) return res.release;
    const holder = res.holder;
    if (res.error || Date.now() >= deadline) {
      const msg = res.error
        ? `Failed to acquire lock for ${label}: ${res.error}`
        : `Lock active for ${label} (held by PID ${holder?.pid ?? 'unknown'}, owner=${holder?.owner ?? 'unknown'}).`;
      const lockErr = new Error(msg);
      lockErr.code = 'LOCKED';
      lockErr.exitCode = 5;
      lockErr.lock = holder;
      throw lockErr;
    }
    await sleep(30);
  }
}

function makeBoundedCollector(limitBytes = MAX_CAPTURE_BYTES) {
  const decoder = new StringDecoder('utf8');
  let out = '';
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      const isBuf = Buffer.isBuffer(chunk);
      const len = isBuf ? chunk.length : Buffer.byteLength(chunk, 'utf8');
      if (bytes + len <= limitBytes) {
        out += isBuf ? decoder.write(chunk) : String(chunk);
        bytes += len;
      } else if (!truncated) {
        const remain = Math.max(0, limitBytes - bytes);
        if (remain > 0 && isBuf) out += decoder.write(chunk.subarray(0, remain));
        else if (remain > 0) out += String(chunk).slice(0, remain);
        truncated = true;
        bytes = limitBytes;
      }
    },
    finish() {
      const tail = decoder.end();
      if (!truncated && tail) out += tail;
      if (truncated) out += '\n...[OUTPUT_TRUNCATED]...\n';
      return out;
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

function resolveBinaryFromPath(name) {
  return new Promise((resolve) => {
    const cmd = IS_WIN ? 'where.exe' : 'which';
    execFile(cmd, [name], { windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const lines = String(stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (lines.length === 0) return resolve(null);
      if (IS_WIN) {
        const exe = lines.find((l) => l.toLowerCase().endsWith('.exe'));
        if (exe) return resolve(exe);
        const shim = lines.find((l) => /\.(cmd|bat)$/i.test(l));
        if (shim) return resolve(shim);
      }
      return resolve(lines[0]);
    });
  });
}

function buildWorktreeShellEnv(repoCwd, worktreeDir) {
  const env = { ...process.env };
  if (repoCwd) env.DUO_MAIN_REPO = path.resolve(repoCwd);
  if (worktreeDir) env.DUO_WORKTREE_DIR = path.resolve(worktreeDir);
  if (worktreeDir) {
    const srcDir = path.join(path.resolve(worktreeDir), 'src');
    try {
      if (fs.lstatSync(srcDir).isDirectory()) {
        const cur = env.PYTHONPATH || '';
        const parts = cur ? cur.split(path.delimiter).filter(Boolean) : [];
        const srcKey = IS_WIN ? srcDir.toLowerCase() : srcDir;
        const alreadyFirst = parts.length > 0 && (IS_WIN ? parts[0].toLowerCase() === srcKey : parts[0] === srcKey);
        if (!alreadyFirst) {
          env.PYTHONPATH = [
            srcDir,
            ...parts.filter((p) => (IS_WIN ? p.toLowerCase() !== srcKey : p !== srcKey)),
          ].join(path.delimiter);
        }
      }
    } catch {
      // No src/ directory in worktree — keep PYTHONPATH unchanged.
    }
  }
  return env;
}

function spawnShellCommandAsync(cmdStr, cwd, timeoutSec, repoCwd = null) {
  return new Promise((resolve) => {
    const shellBin = IS_WIN ? (process.env.ComSpec || 'cmd.exe') : 'sh';
    const shellArgs = IS_WIN ? ['/d', '/s', '/c', `"${cmdStr}"`] : ['-lc', cmdStr];
    const child = spawn(shellBin, shellArgs, {
      cwd,
      env: buildWorktreeShellEnv(repoCwd, cwd),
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

const DEFAULT_SOFT_GRACE_SEC = 60;
const DEFAULT_ACTIVE_WINDOW_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_STALL_EXTEND_MAX_MS = 300_000;
const SMART_PRESERVE_CATEGORIES = new Set(['TIMEOUT', 'STALL_TIMEOUT']);
const SHELL_TOOL_NAME_RE = /^(bash|shell|powershell|pwsh|cmd|exec|terminal|run_command|sh)$/i;
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'done', 'error', 'failed', 'cancelled', 'canceled']);

function parseLiveOpFromLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed[0] !== '{') return null;
  try {
    const ev = JSON.parse(trimmed);
    if (ev.type === 'tool_use' && ev.part) {
      const toolName = String(ev.part.tool || ev.part.name || 'tool');
      const inputObj = ev.part.state?.input || ev.part.input || {};
      const cmdStr = typeof inputObj.command === 'string' ? inputObj.command : '';
      const targetPath = typeof inputObj.path === 'string'
        ? inputObj.path
        : (typeof inputObj.filePath === 'string' ? inputObj.filePath : '');
      const summary = cmdStr
        ? cmdStr.slice(0, 100)
        : (targetPath ? targetPath.slice(0, 100) : String(ev.part.state?.title || '').slice(0, 100));
      return summary ? `${toolName}: ${summary}` : toolName;
    }
  } catch {
    // Ignore non-JSON lines
  }
  return null;
}

function spawnBinaryAsync(binPath, args, cwd, timeoutSec, stallTimeoutSec = 0, options = {}) {
  return new Promise((resolve) => {
    const isCmdShim = IS_WIN && /\.(cmd|bat)$/i.test(binPath);
    let child;
    try {
      if (isCmdShim) {
        const cmdLine = buildCmdShimLine(binPath, args);
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
          cwd,
          ...(options.env ? { env: options.env } : {}),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsVerbatimArguments: true,
          windowsHide: true,
          shell: false,
        });
      } else {
        child = spawn(binPath, args, {
          cwd,
          ...(options.env ? { env: options.env } : {}),
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: !IS_WIN,
          windowsHide: true,
          shell: false,
        });
      }
    } catch (err) {
      resolve({ status: -1, signal: null, pid: null, stdout: '', stderr: err?.message || String(err), timedOut: false, stalled: false, graceExtended: false });
      return;
    }

    const outCol = makeBoundedCollector();
    const errCol = makeBoundedCollector();
    const startedAt = Date.now();
    let lastOutputAt = startedAt;
    let timedOut = false;
    let stalled = false;
    let graceUsed = false;
    let stallTimer = null;
    let graceTimer = null;
    let heartbeatTimer = null;
    let liveLineBuf = '';
    let liveLastOp = null;
    let lastMeaningfulEventType = null;
    const pendingShellCallIds = new Set();
    let stallExtendedForCurrentGap = false;
    let stallGraceExtendedEver = false;

    const updateInFlightStateFromLine = (line) => {
      const trimmed = String(line || '').trim();
      if (!trimmed || trimmed[0] !== '{') return;
      try {
        const ev = JSON.parse(trimmed);
        if (ev.type === 'background_wait') {
          lastMeaningfulEventType = 'background_wait';
          return;
        }
        if (ev.type === 'tool_use' || ev.part?.type === 'tool') {
          const part = ev.part || ev;
          const toolName = String(part.tool || part.name || ev.tool || '');
          const callId = String(part.callID || part.callId || part.id || ev.callID || ev.callId || ev.id || '');
          const status = String(part.state?.status || ev.state?.status || '').toLowerCase();
          if (SHELL_TOOL_NAME_RE.test(toolName)) {
            if (status === 'running' || status === 'pending') {
              if (callId) pendingShellCallIds.add(callId);
              lastMeaningfulEventType = 'shell_running';
            } else if (TERMINAL_TOOL_STATUSES.has(status)) {
              if (callId) pendingShellCallIds.delete(callId);
              if (pendingShellCallIds.size === 0) lastMeaningfulEventType = 'other';
            }
          } else if (pendingShellCallIds.size === 0) {
            lastMeaningfulEventType = 'other';
          }
          return;
        }
        if (ev.type === 'tool_result') {
          const callId = String(ev.callID || ev.callId || ev.id || ev.part?.callID || '');
          if (callId) pendingShellCallIds.delete(callId);
          if (pendingShellCallIds.size === 0) lastMeaningfulEventType = 'other';
          return;
        }
        if (ev.type === 'step_finish' || ev.type === 'error') {
          pendingShellCallIds.clear();
          lastMeaningfulEventType = 'other';
          return;
        }
        if (ev.type === 'step_start' || ev.type === 'text') {
          if (pendingShellCallIds.size === 0) lastMeaningfulEventType = 'other';
        }
      } catch {
        // Ignore non-JSON lines
      }
    };

    const isInFlightSilentWork = () => (
      lastMeaningfulEventType === 'background_wait' || pendingShellCallIds.size > 0
    );

    const graceSec = Number.isFinite(Number(options.graceSec)) && Number(options.graceSec) >= 0
      ? Number(options.graceSec)
      : (timeoutSec >= 60 ? DEFAULT_SOFT_GRACE_SEC : 0);
    const activeWindowMs = Number.isFinite(Number(options.activeWindowMs)) && Number(options.activeWindowMs) > 0
      ? Number(options.activeWindowMs)
      : DEFAULT_ACTIVE_WINDOW_MS;
    const heartbeatMs = Number.isFinite(Number(options.heartbeatMs)) && Number(options.heartbeatMs) > 0
      ? Number(options.heartbeatMs)
      : DEFAULT_HEARTBEAT_MS;
    const onHeartbeat = typeof options.onHeartbeat === 'function' ? options.onHeartbeat : null;

    const clearAllTimers = () => {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (stallTimer) clearTimeout(stallTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    };

    const resetStallTimer = () => {
      if (!(stallTimeoutSec > 0)) return;
      if (stallTimer) clearTimeout(stallTimer);
      const stallTimeoutMs = stallTimeoutSec * 1000;
      stallTimer = setTimeout(() => {
        if (timedOut) return;
        if (!stallExtendedForCurrentGap && isInFlightSilentWork()) {
          const targetTotalSilenceMs = Math.min(Math.max(stallTimeoutMs, DEFAULT_STALL_EXTEND_MAX_MS), stallTimeoutMs * 2);
          const silentSoFarMs = Date.now() - lastOutputAt;
          const extraMs = targetTotalSilenceMs - silentSoFarMs;
          const remainingWallMs = timeoutSec > 0 ? Math.max(0, (startedAt + timeoutSec * 1000) - Date.now()) : extraMs;
          const grantMs = timeoutSec > 0 ? Math.min(extraMs, remainingWallMs) : extraMs;
          if (grantMs > 0) {
            stallExtendedForCurrentGap = true;
            stallGraceExtendedEver = true;
            if (onHeartbeat) {
              try {
                onHeartbeat({
                  event: 'STALL_GRACE',
                  lastOp: liveLastOp,
                  elapsedSec: Math.round((Date.now() - startedAt) / 1000),
                  graceExtended: graceUsed,
                  stallGraceExtended: true,
                  extendMs: grantMs,
                });
              } catch { /* ignore */ }
            }
            stallTimer = setTimeout(() => {
              if (!timedOut) {
                stalled = true;
                void killProcessTreeAsync(child.pid);
              }
            }, grantMs);
            return;
          }
        }
        stalled = true;
        void killProcessTreeAsync(child.pid);
      }, stallTimeoutMs);
    };

    const timer = timeoutSec > 0
      ? setTimeout(() => {
          const recentlyActive = (Date.now() - lastOutputAt) < activeWindowMs;
          if (!graceUsed && graceSec > 0 && recentlyActive) {
            graceUsed = true;
            if (onHeartbeat) {
              try {
                onHeartbeat({
                  event: 'SOFT_GRACE',
                  lastOp: liveLastOp,
                  elapsedSec: Math.round((Date.now() - startedAt) / 1000),
                  graceExtended: true,
                  graceSec,
                });
              } catch { /* ignore */ }
            }
            graceTimer = setTimeout(() => {
              timedOut = true;
              if (stallTimer) clearTimeout(stallTimer);
              void killProcessTreeAsync(child.pid);
            }, graceSec * 1000);
            return;
          }
          timedOut = true;
          if (stallTimer) clearTimeout(stallTimer);
          void killProcessTreeAsync(child.pid);
        }, timeoutSec * 1000)
      : null;

    resetStallTimer();

    if (onHeartbeat && heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        try {
          onHeartbeat({
            event: 'HEARTBEAT',
            lastOp: liveLastOp,
            elapsedSec: Math.round((Date.now() - startedAt) / 1000),
            graceExtended: graceUsed,
          });
        } catch { /* ignore */ }
      }, heartbeatMs);
      if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
    }

    child.stdout.on('data', (chunk) => {
      lastOutputAt = Date.now();
      stallExtendedForCurrentGap = false;
      outCol.push(chunk);
      resetStallTimer();
      liveLineBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      const lines = liveLineBuf.split(/\r?\n/);
      liveLineBuf = lines.pop() || '';
      for (const ln of lines) {
        updateInFlightStateFromLine(ln);
        const op = parseLiveOpFromLine(ln);
        if (op) liveLastOp = op;
      }
      if (liveLineBuf.length > 65536) liveLineBuf = liveLineBuf.slice(-4096);
    });
    child.stderr.on('data', (chunk) => {
      lastOutputAt = Date.now();
      stallExtendedForCurrentGap = false;
      errCol.push(chunk);
      resetStallTimer();
    });

    child.on('error', (err) => {
      clearAllTimers();
      const stderr = errCol.finish();
      resolve({ status: -1, signal: null, pid: child.pid ?? null, stdout: outCol.finish(), stderr: `${stderr}\n${err.message}`.trim(), timedOut, stalled, graceExtended: graceUsed, stallGraceExtended: stallGraceExtendedEver });
    });

    child.on('close', (code, signal) => {
      clearAllTimers();
      resolve({ status: code ?? -1, signal: signal ?? null, pid: child.pid ?? null, stdout: outCol.finish(), stderr: errCol.finish(), timedOut, stalled, graceExtended: graceUsed, stallGraceExtended: stallGraceExtendedEver });
    });
  });
}

async function ensureProcessDead(pid, maxWaitMs = 2000) {
  if (!pid) return true;
  const deadline = Date.now() + maxWaitMs;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await killProcessTreeAsync(pid);
    await sleep(50);
  }
  return !isPidAlive(pid);
}

function snapshotWorktreeFiles(worktreeDir, changedFiles) {
  const snap = new Map();
  for (const rel of (changedFiles || [])) {
    const key = normPathKey(rel);
    const safe = assertSafeChildPath(worktreeDir, rel, { rejectSymlink: true });
    if (!safe.ok) {
      snap.set(key, `UNSAFE:${safe.reason || 'invalid'}`);
      continue;
    }
    try {
      const st = fs.lstatSync(safe.absPath);
      if (st.isSymbolicLink()) {
        snap.set(key, `LINK:${fs.readlinkSync(safe.absPath)}`);
      } else if (st.isFile()) {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(safe.absPath)).digest('hex');
        snap.set(key, `FILE:${st.size}:${hash}`);
      } else {
        snap.set(key, `OTHER:${st.mode}`);
      }
    } catch (err) {
      if (err?.code === 'ENOENT') snap.set(key, 'DELETED');
      else snap.set(key, `ERR:${err?.code || 'UNKNOWN'}`);
    }
  }
  return snap;
}

function diffWorktreeSnapshots(beforeSnap, afterSnap) {
  const delta = [];
  const keys = new Set([...beforeSnap.keys(), ...afterSnap.keys()]);
  for (const k of keys) {
    if (beforeSnap.get(k) !== afterSnap.get(k)) delta.push(k);
  }
  return delta;
}

function commitBatchCheckpoint(worktreeDir, taskId, agentId, label, changedFiles = []) {
  const files = Array.from(new Set((changedFiles || []).filter(Boolean)));
  if (files.length === 0) {
    const head = runGit(worktreeDir, ['rev-parse', 'HEAD']);
    return { ok: true, committed: false, sha: head.ok ? head.stdout : null };
  }
  const st = runGit(worktreeDir, ['status', '--porcelain', '--', ...files], { trim: false });
  if (!st.ok) {
    const head = runGit(worktreeDir, ['rev-parse', 'HEAD']);
    return { ok: false, committed: false, sha: head.ok ? head.stdout : null, error: st.stderr || 'git status failed' };
  }
  if (!st.stdout.trim()) {
    const head = runGit(worktreeDir, ['rev-parse', 'HEAD']);
    return { ok: true, committed: false, sha: head.ok ? head.stdout : null };
  }
  const addRes = runGit(worktreeDir, ['add', '-A', '--', ...files]);
  if (!addRes.ok) {
    const head = runGit(worktreeDir, ['rev-parse', 'HEAD']);
    return { ok: false, committed: false, sha: head.ok ? head.stdout : null, error: addRes.stderr || addRes.stdout };
  }
  const commitRes = runGit(worktreeDir, [
    '-c', 'user.name=opencode-duo',
    '-c', 'user.email=duo@local',
    '-c', 'commit.gpgsign=false',
    'commit', '--no-verify',
    '-m', `duo(${taskId}/${agentId}): checkpoint ${label}`,
  ]);
  const head = runGit(worktreeDir, ['rev-parse', 'HEAD']);
  return {
    ok: commitRes.ok,
    committed: commitRes.ok,
    sha: head.ok ? head.stdout : null,
    ...(commitRes.ok ? {} : { error: commitRes.stderr || commitRes.stdout }),
  };
}

function resetWorktreeToCheckpoint(worktreeDir, checkpointSha, validChangedFiles, batchDir, stepTag, editableFiles) {
  if (!checkpointSha) return { reset: false, patchFile: null, archivedUntrackedDir: null, warnings: ['Missing checkpoint SHA'], error: 'Missing checkpoint SHA' };
  let patchFile = null;
  let archivedUntrackedDir = null;
  const warnings = [];
  const diffRes = runGit(worktreeDir, ['diff', '--binary', checkpointSha], { encoding: null, maxBuffer: 25 * 1024 * 1024 });
  if (!diffRes.ok) {
    warnings.push(`git diff failed before reset: ${diffRes.stderr || `exit ${diffRes.status}`}`);
  } else if (diffRes.stdout && diffRes.stdout.length > 0) {
    patchFile = path.join(batchDir, `failed-attempt-${stepTag}.patch`);
    try {
      const rawBuf = diffRes.stdout;
      const isBinary = rawBuf.includes(0);
      if (!isBinary) {
        const text = rawBuf.toString('utf8');
        if (!/^GIT binary patch$/m.test(text)) {
          fs.writeFileSync(patchFile, redactSecrets(text), 'utf8');
        } else {
          fs.writeFileSync(patchFile, rawBuf);
        }
      } else {
        fs.writeFileSync(patchFile, rawBuf);
      }
    } catch (err) {
      warnings.push(`Failed to save patch archive: ${err?.message || String(err)}`);
      patchFile = null;
    }
  }
  // Archive untracked files BEFORE unlinking; never unlink a file whose archive copy failed.
  const untrackedArchived = [];
  const archiveBase = path.join(batchDir, `failed-untracked-${stepTag}`);
  for (const rel of (validChangedFiles || [])) {
    const safe = assertSafeChildPath(worktreeDir, rel, { rejectSymlink: true });
    if (!safe.ok) {
      warnings.push(`Skipped unsafe untracked path during reset: ${rel}`);
      continue;
    }
    let st;
    try {
      st = fs.lstatSync(safe.absPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') warnings.push(`Cannot stat untracked file ${rel}: ${err?.message || err?.code}`);
      continue;
    }
    if (st.isSymbolicLink()) {
      warnings.push(`Skipped symlink during untracked cleanup: ${rel}`);
      continue;
    }
    if (!st.isFile()) continue;
    const tracked = runGit(worktreeDir, ['ls-files', '--error-unmatch', '--', safe.relPath]).ok;
    if (tracked) continue;
    const dst = assertSafeChildPath(archiveBase, safe.relPath, { rejectSymlink: false });
    if (!dst.ok) {
      warnings.push(`Unsafe archive destination for ${rel}; leaving file intact`);
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dst.absPath), { recursive: true });
      fs.copyFileSync(safe.absPath, dst.absPath);
      archivedUntrackedDir = archiveBase;
      untrackedArchived.push(safe);
    } catch (err) {
      warnings.push(`Archive copy failed for ${rel} (file preserved): ${err?.message || String(err)}`);
    }
  }
  const resetRes = runGit(worktreeDir, ['reset', '--hard', checkpointSha]);
  if (!resetRes.ok) {
    applyWorktreeWriteProtection(worktreeDir, editableFiles);
    const errMsg = resetRes.stderr || resetRes.stdout || 'git reset --hard failed';
    warnings.push(`git reset --hard failed (untracked files preserved): ${errMsg}`);
    return { reset: false, patchFile, archivedUntrackedDir, warnings, error: errMsg };
  }
  for (const safe of untrackedArchived) {
    try {
      const st = fs.lstatSync(safe.absPath);
      if (st.isSymbolicLink()) {
        warnings.push(`Skipped unlinking symlink after reset: ${safe.relPath}`);
        continue;
      }
      try { fs.chmodSync(safe.absPath, st.mode | 0o200); } catch { /* ignore */ }
      fs.unlinkSync(safe.absPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        warnings.push(`Failed to remove untracked file ${safe.relPath} after reset: ${err?.message || String(err)}`);
      }
    }
  }
  applyWorktreeWriteProtection(worktreeDir, editableFiles);
  return { reset: true, patchFile, archivedUntrackedDir, warnings, error: null };
}

function runCodeQualityGuards({ worktreeDir, ownership, agentId, changedFiles, batchLabel, syntaxCheck, crossLaneCheck }) {
  if (syntaxCheck && changedFiles.length > 0) {
    const syn = runFastSyntaxCheck(worktreeDir, changedFiles);
    if (!syn.ok) {
      const detail = syn.errors.map((e) => `${e.file}: ${e.message}`).join(' | ');
      return { ok: false, status: 'SYNTAX_ERROR', reason: `Shift-left syntax/JSON check failed in ${batchLabel}: ${detail}` };
    }
  }
  if (crossLaneCheck && changedFiles.length > 0) {
    const crossHits = detectCrossLaneImports(worktreeDir, ownership, { onlyAgent: agentId, onlyFiles: changedFiles });
    if (crossHits.length > 0) {
      const detail = crossHits.map((c) => `${c.from_file} -> ${c.to_file} (${c.to_agent})`).join(', ');
      return { ok: false, status: 'CROSS_LANE_IMPORT', reason: `Shift-left cross-lane import violation in ${batchLabel}: ${detail} (use frozen contract instead)` };
    }
  }
  return { ok: true };
}

function buildBoundedDeltaContext(worktreeDir, baseRef, relFiles = [], maxChars = 2400) {
  if (!worktreeDir || !baseRef) return '';
  try {
    const safeFiles = (Array.isArray(relFiles) ? relFiles : [])
      .map((f) => String(f || '').trim())
      .filter((f) => f && !f.startsWith('-') && !f.includes('\0'));
    const pathArgs = safeFiles.length > 0 ? ['--', ...safeFiles] : [];
    const statRes = runGit(worktreeDir, ['--no-pager', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--stat', baseRef, ...pathArgs]);
    const diffRes = runGit(worktreeDir, ['--no-pager', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '-U2', baseRef, ...pathArgs]);
    const statTxt = statRes.ok ? redactSecrets(String(statRes.stdout || '').trim()) : '';
    let diffTxt = diffRes.ok ? redactSecrets(String(diffRes.stdout || '').trim()) : '';
    if (!statTxt && !diffTxt) return '';
    if (diffTxt.length > maxChars) {
      diffTxt = `${diffTxt.slice(0, maxChars)}\n... [delta truncated to ${maxChars} chars]`;
    }
    const parts = ['\n## Delta Context (Changed Since Checkpoint)'];
    if (statTxt) parts.push('```text', statTxt.slice(0, 800), '```');
    if (diffTxt) parts.push('```diff', diffTxt, '```');
    return `${parts.join('\n')}\n`;
  } catch {
    return '';
  }
}

function publishPeerContext(taskDir, agentId, worktreeDir, baseCommit, audit, summary) {
  const outPath = path.join(taskDir, 'runner', `peer-context-${agentId}.md`);
  const diffStat = baseCommit ? runGit(worktreeDir, ['diff', '--stat', baseCommit]).stdout : '';
  const lines = [
    `# Read-Only Peer Context: ${agentId}`,
    `- **Updated:** \`${new Date().toISOString()}\``,
    `- **Changed Files (${audit.changed_files.length}):**`,
    ...(audit.changed_files.length > 0 ? audit.changed_files.map((f) => `  - \`${f}\``) : ['  - (none yet)']),
    '',
    '## `git diff --stat`',
    '```text',
    diffStat || '(no diff yet)',
    '```',
    '',
  ];
  if (summary) {
    lines.push('## Latest Summary');
    lines.push(String(summary).slice(0, 800));
    lines.push('');
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  return outPath;
}

export function createInitialAgentState(taskId, agentId, primaryModel, editableFiles, baseCommit) {
  return {
    task_id: taskId,
    agent_id: agentId,
    status: 'INITIALIZED',
    failover_state: FAILOVER_STATES.PRIMARY_ACTIVE,
    primary_model: primaryModel,
    active_model: primaryModel,
    used_fallback: false,
    retry_count: 0,
    failover_count: 0,
    iteration: 0,
    session_id: null,
    worktree_dir: null,
    branch: null,
    base_commit: baseCommit || null,
    editable_files: editableFiles || [],
    batch_mode: 'auto',
    batch_source: 'single',
    batch_plan: [],
    current_batch_index: 0,
    completed_batches: 0,
    total_batches: 0,
    batch_progress_file: null,
    changed_files: [],
    frozen_violations: [],
    ownership_violations: [],
    last_operation: null,
    last_error: null,
    last_category: null,
    last_reason: null,
    recovery_file: null,
    started_at: null,
    finished_at: null,
    updated_at: new Date().toISOString(),
    history: [],
  };
}

function peerIdOf(agentId) {
  return agentId === 'agent-01' ? 'agent-02' : 'agent-01';
}

function resolveHandoffPath(taskDir, agentId, iteration) {
  const iterHandoff = path.join(taskDir, agentId, `iter-${pad2(iteration)}`, 'handoff.md');
  if (fs.existsSync(iterHandoff)) return iterHandoff;
  const rootHandoff = path.join(taskDir, agentId, 'handoff.md');
  if (fs.existsSync(rootHandoff)) return rootHandoff;
  return null;
}

function writeBatchProgressMarkdown({
  taskDir,
  taskId,
  agentId,
  iteration,
  worktreeDir,
  baseCommit,
  batchPlan,
  changedFiles,
  latestSummary,
}) {
  const outPath = path.join(taskDir, agentId, `iter-${pad2(iteration)}`, 'batch-progress.md');
  const diffStat = baseCommit ? runGit(worktreeDir, ['diff', '--stat', baseCommit]).stdout : '';
  const doneCount = batchPlan.filter((b) => b.status === 'DONE').length;
  const lines = [
    `# Intra-Lane Batch Progress: ${taskId} / ${agentId} (Iteration ${pad2(iteration)})`,
    '',
    `- **Updated:** \`${new Date().toISOString()}\``,
    `- **Progress:** ${doneCount}/${batchPlan.length} batches DONE *(same iteration, NOT rework/replan)*`,
    `- **Worktree:** \`${worktreeDir}\``,
    '',
    '## Batch Status',
    ...batchPlan.map((b) => {
      const filesText = b.editable_files.join(', ');
      const note = b.summary ? ` — ${String(b.summary).replace(/[\r\n]+/g, ' ').slice(0, 140)}` : '';
      return `- [${b.status === 'DONE' ? 'x' : ' '}] **${b.id}** (${b.status}): \`${filesText}\`${note}`;
    }),
    '',
    '## Cumulative Changed Files in Worktree',
    ...(changedFiles.length > 0 ? changedFiles.map((f) => `- \`${f}\``) : ['- (none yet)']),
    '',
    '## `git diff --stat`',
    '```text',
    diffStat || '(no diff yet)',
    '```',
    '',
  ];
  if (latestSummary) {
    lines.push('## Latest Batch Summary');
    lines.push(String(latestSummary).slice(0, 1000));
    lines.push('');
  }
  lines.push('## Continuity Rules');
  lines.push('- Do **NOT** revert, reset, or redo work from batches already marked `[x] DONE`.');
  lines.push('- Focus edits on the current batch files (and keep prior completed files valid).');
  lines.push('- NEVER modify files outside this lane\'s immutable `Editable Allowlist` or `Frozen Files`.');
  lines.push('');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  return outPath;
}

async function runAgentLane({
  agentId,
  repoCwd,
  taskDir,
  taskId,
  baseCommit,
  ownership,
  ownershipPath,
  frozenFiles,
  opencodePath,
  nextIter,
  timeoutSec,
  stallTimeoutSec = 0,
  retryDelayMs,
  allowNoChange,
  resumeMode,
  linkDeps = true,
  laneSelfTests = {},
  // Build or resume dynamic intra-lane sub-batch plan (ALL batches belong to the SAME iteration;
  // NOT counted as rework, replan, or extra iteration!).
  batchMode = 'auto',
  batchesPerLane = null,
  maxFilesPerBatch = null,
  syntaxCheck = true,
  crossLaneCheck = true,
  maxRepairPerBatch = DEFAULT_MAX_REPAIR_PER_BATCH,
  maxModelSwitchPerBatch = DEFAULT_MAX_MODEL_SWITCH_PER_BATCH,
  preparedWorktree = null,
  budget = null,
  sharedBudget = null,
  forceOverride = false,
}) {
  const agentDir = path.join(taskDir, agentId);
  const iterDir = path.join(agentDir, `iter-${pad2(nextIter)}`);
  fs.mkdirSync(iterDir, { recursive: true });
  const statePath = path.join(agentDir, 'state.json');
  const lockPath = path.join(agentDir, '.lock');
  const specPath = path.join(taskDir, 'spec.md');
  const interfacesPath = path.join(taskDir, 'interfaces.md');
  const peerContextPath = path.join(taskDir, 'runner', `peer-context-${peerIdOf(agentId)}.md`);

  const laneOwnership = ownership[agentId];
  const editableFiles = laneOwnership.editable_files;
  const registry = readModelRegistry(taskDir);
  const regAgent = registry?.agents?.[agentId];

  const existing = readJsonSafe(statePath);
  const agentState = existing
    ? { ...createInitialAgentState(taskId, agentId, laneOwnership.primary_model, editableFiles, baseCommit), ...existing }
    : createInitialAgentState(taskId, agentId, laneOwnership.primary_model, editableFiles, baseCommit);

  // If --resume and this lane already reached READY cleanly on the current baseline, skip re-running!
  if (resumeMode && agentState.status === 'READY' && agentState.base_commit === baseCommit) {
    return {
      agent_id: agentId,
      status: 'READY',
      skipped_already_ready: true,
      exitCode: 0,
      state: agentState,
    };
  }
  // F-14: Refuse --resume when repair budget is already exhausted on this iteration.
  if (resumeMode && Number(agentState.iteration) === nextIter && agentState.repair_exhausted === true && !forceOverride) {
    const reason = `${agentId} repair budget already exhausted for iter-${pad2(nextIter)}; refusing --resume without --force-override.`;
    return {
      agent_id: agentId,
      status: agentState.status || 'SELF_TEST_FAILED',
      exitCode: 1,
      error: reason,
      repair_exhausted: true,
      state: agentState,
    };
  }

  let releaseLock;
  try {
    releaseLock = await acquireScopedLock(lockPath, 'swarm-lane', `${taskId}/${agentId}`);
  } catch (err) {
    return {
      agent_id: agentId,
      status: 'LOCKED',
      exitCode: 5,
      error: err.message,
      state: agentState,
    };
  }

  const persist = (patch) => {
    Object.assign(agentState, patch, { updated_at: new Date().toISOString() });
    writeJsonAtomic(statePath, agentState);
  };

  try {
    const wtRes = preparedWorktree || ensureAgentWorktree(repoCwd, taskDir, taskId, agentId, baseCommit, { clean: false, linkDeps });
    if (!wtRes.ok) {
      persist({ status: 'EXEC_ERROR', last_error: wtRes.error, finished_at: new Date().toISOString() });
      return { agent_id: agentId, status: 'EXEC_ERROR', exitCode: 1, error: wtRes.error, state: agentState };
    }

    const worktreeDir = wtRes.worktreeDir;
    const branchName = wtRes.branchName;
    if (!preparedWorktree) applyWorktreeWriteProtection(worktreeDir, editableFiles);

    const handoffPath = resolveHandoffPath(taskDir, agentId, nextIter);
    if (!handoffPath) {
      const msg = `Missing handoff.md for ${agentId} (expected ${path.join(agentDir, 'handoff.md')})`;
      persist({ status: 'EXEC_ERROR', last_error: msg, worktree_dir: worktreeDir, branch: branchName, finished_at: new Date().toISOString() });
      return { agent_id: agentId, status: 'EXEC_ERROR', exitCode: 1, error: msg, state: agentState };
    }

    // Build or resume dynamic intra-lane sub-batch plan (ALL batches belong to the SAME iteration;
    // NOT counted as rework, replan, or extra iteration!).
    const canReuseBatchPlan =
      resumeMode &&
      agentState.iteration === nextIter &&
      Array.isArray(agentState.batch_plan) &&
      agentState.batch_plan.length > 0;

    let batchPlan;
    let batchSource = agentState.batch_source || 'auto_balanced';
    if (canReuseBatchPlan) {
      batchPlan = agentState.batch_plan;
    } else {
      const built = buildBalancedBatches(editableFiles, {
        repoCwd: worktreeDir,
        batchMode,
        targetBatches: batchesPerLane,
        maxFilesPerBatch,
        explicitBatches: laneOwnership.batches || null,
      });
      batchSource = built.source;
      batchPlan = built.batches.map((b) => ({
        ...b,
        status: 'PENDING',
        changed_files: [],
        repair_count: 0,
        model_switches: 0,
        checkpoint_sha: null,
        session_id: null,
        summary: null,
        finished_at: null,
      }));
    }

    const totalBatches = batchPlan.length;
    const isMultiBatch = totalBatches > 1;
    const batchProgressRel = `.duo-loop/${taskId}/${agentId}/iter-${pad2(nextIter)}/batch-progress.md`;
    const batchProgressAbs = path.join(iterDir, 'batch-progress.md');

    const headRes = runGit(worktreeDir, ['rev-parse', 'HEAD']);
    // Preserve HEAD as checkpoint base on both resume and REWORK over a reused worktree.
    let lastCheckpointSha = (headRes.ok ? headRes.stdout : null) || baseCommit;
    let currentModel = regAgent?.active_model || laneOwnership.primary_model;
    let currentSessionId = resumeMode ? (agentState.session_id || null) : null;
    let usedFallback = Boolean(regAgent?.used_fallback || currentModel !== laneOwnership.primary_model);
    let totalRetries = Number(resumeMode && Number(agentState.iteration) === nextIter ? (agentState.retry_count || 0) : 0);
    let totalRepairs = Number(resumeMode && Number(agentState.iteration) === nextIter ? (agentState.repair_count || 0) : 0);
    let totalCostUsd = 0;
    let hasUsageCost = false;
    let totalCheckpointResets = Number(agentState.checkpoint_resets || 0);
    let totalFailovers = Number(agentState.failover_count || 0);
    const canReuseLaneCounters = resumeMode && Number(agentState.iteration) === nextIter;
    let laneRepairAttempts = canReuseLaneCounters ? Number(agentState.lane_repair_attempts || 0) : 0;
    let laneModelSwitches = canReuseLaneCounters ? Number(agentState.lane_model_switches || 0) : 0;
    let laneAttemptSeq = canReuseLaneCounters ? Number(agentState.lane_attempt_seq || 0) : 0;
    let laneGuardOk = canReuseLaneCounters && agentState.lane_guard_ok !== undefined ? Boolean(agentState.lane_guard_ok) : true;
    let laneGuardFailureStatus = canReuseLaneCounters ? (agentState.lane_guard_failure_status || null) : null;
    let laneLastFailureNote = canReuseLaneCounters ? String(agentState.lane_last_failure_note || '') : '';

    const recordUsage = (stdoutText) => {
      const usage = extractUsageCostUsd(stdoutText);
      if (usage.hasUsageCost) {
        totalCostUsd += usage.costUsd;
        hasUsageCost = true;
        if (sharedBudget && typeof sharedBudget === 'object') {
          sharedBudget.spentUsd = Number((Number(sharedBudget.spentUsd || 0) + usage.costUsd).toFixed(6));
          sharedBudget.hasUsageCost = true;
        }
      }
    };

    const checkBudgetExhausted = (phaseLabel) => {
      const cap = Number(budget?.max_cost_usd || 0);
      const spent = sharedBudget && typeof sharedBudget === 'object'
        ? Number(sharedBudget.spentUsd || 0)
        : Number(budget?.spent_usd || 0) + totalCostUsd;
      if (cap > 0 && spent >= cap && !forceOverride) {
        const msg = `Budget limit ($${cap}) reached during ${phaseLabel} (spent $${spent.toFixed(6)}). STOP and escalate to user.`;
        persist({
          status: 'BUDGET_EXHAUSTED',
          active_model: currentModel,
          batch_plan: batchPlan,
          lane_repair_attempts: laneRepairAttempts,
          lane_model_switches: laneModelSwitches,
          lane_attempt_seq: laneAttemptSeq,
          last_error: msg,
          last_category: 'BUDGET_EXHAUSTED',
          last_reason: msg,
          finished_at: new Date().toISOString(),
          history: [
            ...agentState.history,
            { model: currentModel, status: 'BUDGET_EXHAUSTED', spent_usd: spent, max_cost_usd: cap, reason: msg, at: new Date().toISOString() },
          ],
        });
        return { agent_id: agentId, status: 'BUDGET_EXHAUSTED', exitCode: 2, error: msg, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
      }
      return null;
    };

    const failOnAuditError = (errMsg, phaseLabel) => {
      const reason = `Audit failed in ${phaseLabel}: ${errMsg}`;
      persist({
        status: 'AUDIT_ERROR',
        active_model: currentModel,
        batch_plan: batchPlan,
        last_error: reason,
        last_category: 'AUDIT_ERROR',
        last_reason: reason,
        finished_at: new Date().toISOString(),
        history: [
          ...agentState.history,
          { model: currentModel, status: 'AUDIT_ERROR', category: 'AUDIT_ERROR', reason, at: new Date().toISOString() },
        ],
      });
      return { agent_id: agentId, status: 'AUDIT_ERROR', exitCode: 1, error: reason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
    };

    const evaluateSmartTimeoutReset = ({
      worktreeDir,
      checkpointSha,
      audit,
      deltaFiles = null,
      batchDir,
      stepTag,
      editableFiles,
      category,
      syntaxCheck = true,
    }) => {
      if (!CHECKPOINT_RESET_CATEGORIES.has(category)) {
        return { reset: false, preserved: false, preservedFiles: [], patchFile: null, archivedUntrackedDir: null, warnings: [], error: null };
      }
      const isSmartCat = SMART_PRESERVE_CATEGORIES.has(category);
      const cleanOwnership = audit.ownership_violations.length === 0 && audit.frozen_violations.length === 0;
      let candidateFiles = Array.isArray(deltaFiles) ? deltaFiles : (Array.isArray(audit.valid_changes) ? audit.valid_changes : []);

      // When a timeout/stall attempt makes 0 new edits, never wipe previously preserved uncommitted valid edits
      // above checkpointSha, and avoid no-op resets / checkpoint_resets inflation on clean worktrees.
      if (isSmartCat && cleanOwnership && candidateFiles.length === 0 && Array.isArray(deltaFiles)) {
        const uncommAudit = auditWorktreeChanges(worktreeDir, checkpointSha, editableFiles, frozenFiles);
        if (!auditErrorOf(uncommAudit) && uncommAudit.ownership_violations.length === 0 && uncommAudit.frozen_violations.length === 0) {
          const uncommValid = Array.isArray(uncommAudit.valid_changes) ? uncommAudit.valid_changes : [];
          if (uncommValid.length === 0) {
            return {
              reset: false,
              preserved: false,
              preservedFiles: [],
              patchFile: null,
              archivedUntrackedDir: null,
              warnings: [],
              error: null,
            };
          }
          candidateFiles = uncommValid;
        }
      }

      const canSmartPreserve = isSmartCat && cleanOwnership && candidateFiles.length > 0;

      if (canSmartPreserve) {
        const syn = syntaxCheck
          ? runFastSyntaxCheck(worktreeDir, candidateFiles)
          : { ok: true, checked: [], errors: [] };
        if (syn.ok) {
          return {
            reset: false,
            preserved: true,
            preservedFiles: [...candidateFiles],
            syntaxChecked: syn.checked,
            patchFile: null,
            archivedUntrackedDir: null,
            warnings: [],
            error: null,
          };
        }
        const resetRes = resetWorktreeToCheckpoint(worktreeDir, checkpointSha, audit.valid_changes, batchDir, stepTag, editableFiles);
        const synWarn = `Smart timeout preservation rejected due to syntax error(s): ${syn.errors.map((e) => `${e.file}: ${e.message}`).join(' | ')}`;
        return {
          ...resetRes,
          preserved: false,
          preservedFiles: [],
          warnings: [...(resetRes.warnings || []), synWarn],
        };
      }

      const resetRes = resetWorktreeToCheckpoint(worktreeDir, checkpointSha, audit.valid_changes, batchDir, stepTag, editableFiles);
      return { ...resetRes, preserved: false, preservedFiles: [] };
    };

    const buildPostResetRecoveryText = (baseMd, resetInfo, checkpointSha) => {
      if (resetInfo?.preserved) {
        const preservedList = (resetInfo.preservedFiles || []).map((f) => `\`${f}\``).join(', ');
        return `${baseMd}\n\n> **SMART TIMEOUT PRESERVATION NOTICE (v3.6.0):** Valid edits (${preservedList}) passed allowlist and syntax checks and were **PRESERVED** on disk (no checkpoint reset). Inspect \`git status\` and \`git diff\`, verify and finish ONLY remaining gaps or self-tests — do **NOT** rewrite valid files from scratch.\n`;
      }
      if (!resetInfo?.reset) return baseMd;
      const adjusted = baseMd
        .replace(/preserve\s+partial\s+edits/gi, 'start cleanly from the last committed checkpoint (failed attempt edits were reset)')
        .replace(/without reverting or redoing completed valid edits/gi, 'building cleanly from the last committed checkpoint (uncommitted failed edits were reset)');
      const warnLines = Array.isArray(resetInfo.warnings) && resetInfo.warnings.length > 0
        ? `\n- **Reset Warnings:** ${resetInfo.warnings.join(' | ')}`
        : '';
      return `${adjusted}\n\n> **POST-RESET NOTICE:** Uncommitted edits from the failed attempt were RESET to committed checkpoint \`${checkpointSha}\` (archived if present). The git status/diff above reflects the **post-reset** worktree state; do NOT assume deleted partial edits remain on disk.${warnLines}\n`;
    };

    const resolveAgyFastCli = async () => {
      if (process.env.AGY_FAST_CLI && fs.existsSync(process.env.AGY_FAST_CLI)) return process.env.AGY_FAST_CLI;
      const onPath = await resolveBinaryFromPath('agy-fast-mcp');
      if (onPath) return onPath;
      const homeDir = process.env.USERPROFILE || process.env.HOME || '';
      if (homeDir) {
        const candidate = path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-fast', 'dist', 'mcp-server.mjs');
        if (fs.existsSync(candidate)) return candidate;
      }
      return null;
    };
    const agyFastCli = await resolveAgyFastCli();
    const agyFastHint = agyFastCli
      ? ` Optional fast tooling: use \`node "${agyFastCli}" --cli search|outline|check\` for batched read-only searches, outlines, and self-tests (strictly respect your immutable Editable Allowlist).`
      : '';

    const resolvePakaiIndex = (cwd) => {
      if (process.env.PAKAI_INDEX) {
        const envPath = path.resolve(process.env.PAKAI_INDEX);
        if (fs.existsSync(envPath)) return envPath;
      }
      if (cwd) {
        const wsPath = path.join(cwd, '.agents', 'library', 'INDEX.md');
        if (fs.existsSync(wsPath)) return wsPath;
      }
      const homeDir = process.env.USERPROFILE || process.env.HOME || '';
      if (homeDir) {
        const centralPath = path.join(homeDir, '.gemini', 'antigravity', 'scratch', 'antigravity-unified-extensions', '.agents', 'library', 'INDEX.md');
        if (fs.existsSync(centralPath)) return centralPath;
      }
      return null;
    };
    const pakaiIndex = resolvePakaiIndex(repoCwd);
    const pakaiHint = pakaiIndex
      ? ` Optional /pakai Sistem pack (decoupled, lazy-load, read-only): check only relevant §1 Sistem Active entry in "${pakaiIndex}" (e.g. rule:coding-discipline, skill:tdd, skill:diagnosing-bugs); respect allowlist and Frozen Files; skip DS pack, agent:*, mcp:*, and Rejected.`
      : '';

    const buildBatchInstruction = (batch, mode, hasProgressFile) => {
      const allowSummary = editableFiles.join(', ');
      const batchFocus = isMultiBatch
        ? ` SUB-BATCH ${batch.index}/${totalBatches} (${batch.id}, same iteration — NOT rework/replan). Focus ONLY on these files in this step: [${batch.editable_files.join(', ')}]. Keep any previously completed files in this lane intact without redoing them.`
        : '';
      const progressRef = hasProgressFile ? ` Read ${batchProgressAbs} for completed batch context.` : '';
      const isolationRule = ` NEVER read, list, or search other directories under .duo-loop/ outside ${taskDir}.`;
      const contextDiet = ' Context discipline: interfaces.md already defines frozen/shared contracts — read only your batch allowlist files and targeted sections (use outline/ranged reads for large files >250 lines) before editing; start writing promptly without bulk-reading large frozen files.';
      let msg;
      if (mode === 'repair') {
        msg = `REPAIR ${batch.repair_count}/${maxRepairPerBatch} for ${taskId} / ${agentId} (iter ${nextIter}) on SAME active model (${currentModel}).${batchFocus} Read ONLY the attached repair report (includes bounded git delta) and targeted failing lines; do not re-read unchanged files. Fix ONLY the reported gate/test failure while preserving valid completed changes. Immutable Editable Allowlist (ONLY edit these exact files): [${allowSummary}].${isolationRule}${agyFastHint}${pakaiHint} Report concisely.`;
      } else if (mode === 'recovery_preserved') {
        msg = `SMART TIMEOUT RECOVERY for ${taskId} / ${agentId} (iter ${nextIter}).${batchFocus}${progressRef} Valid edits from the timed-out attempt passed syntax checks and were PRESERVED on disk. Read the attached recovery.md and ${fs.existsSync(interfacesPath) ? interfacesPath : handoffPath}, inspect the bounded git delta, verify & finish ONLY remaining work/self-tests without rewriting valid code from scratch. Immutable Editable Allowlist (ONLY edit these exact files): [${allowSummary}].${contextDiet}${isolationRule}${agyFastHint}${pakaiHint} Report concisely.`;
      } else if (mode === 'recovery') {
        msg = `CONTEXT RECOVERY for ${taskId} / ${agentId} (iter ${nextIter}).${batchFocus}${progressRef} Read the attached recovery.md and ${fs.existsSync(interfacesPath) ? interfacesPath : handoffPath}. Inspect git status and git diff in your worktree. Continue ONLY unfinished work from the current worktree state without reverting or redoing committed valid edits. Immutable Editable Allowlist (ONLY edit these exact files): [${allowSummary}].${contextDiet}${isolationRule}${agyFastHint}${pakaiHint} Run relevant self-tests and report concisely.`;
      } else {
        const deltaHint = isMultiBatch && batch.index > 1 ? ' Focus on the progress file delta; do not re-read completed batch files unless an interface changed.' : '';
        msg = `SWARM LANE ${agentId} for ${taskId} (iter ${nextIter}).${batchFocus}${progressRef} Read the attached handoff.md${fs.existsSync(interfacesPath) ? ` and ${interfacesPath}` : ''} (spec.md is optional reference only). You may READ non-secret source files${fs.existsSync(peerContextPath) ? ` and peer context ${peerContextPath}` : ''}. You may ONLY edit/create/delete these exact files: [${allowSummary}]. All other files and Frozen Files are strictly READ-ONLY.${contextDiet}${deltaHint}${isolationRule}${agyFastHint}${pakaiHint} Run relevant self-tests and report concisely.`;
      }
      return msg.replace(/[\r\n\0]+/g, ' ');
    };

    const makeHeartbeatHandler = (phaseLabel) => ({ event, lastOp: liveOp, elapsedSec, graceExtended, graceSec: softGraceSec, stallGraceExtended, extendMs }) => {
      const opText = liveOp || lastOp || `${phaseLabel} (${elapsedSec}s)`;
      if (liveOp) lastOp = liveOp;
      const stallSec = event === 'STALL_GRACE' ? Math.max(0, Math.round((extendMs || 0) / 1000)) : null;
      const extraSec = event === 'SOFT_GRACE' ? Math.max(0, Math.round(Number(softGraceSec ?? DEFAULT_SOFT_GRACE_SEC))) : null;
      persist({
        last_operation: opText,
        heartbeat_at: new Date().toISOString(),
        grace_extended: Boolean(graceExtended),
        ...(extraSec !== null ? { grace_extra_sec: extraSec } : {}),
        ...(stallGraceExtended ? { stall_grace_extended: true } : {}),
        ...(stallSec !== null ? { stall_grace_sec: stallSec } : {}),
        ...(event === 'SOFT_GRACE' ? { last_reason: `Active-tool soft grace (+${extraSec}s) granted during ${phaseLabel}` } : {}),
        ...(event === 'STALL_GRACE' ? { last_reason: `In-flight silent work stall grace (+${stallSec}s) granted during ${phaseLabel}` } : {}),
      });
    };

    const doneInitially = batchPlan.filter((b) => b.status === 'DONE').length;
    persist({
      status: 'RUNNING',
      failover_state: usedFallback ? FAILOVER_STATES.FALLBACK_ACTIVE : FAILOVER_STATES.PRIMARY_ACTIVE,
      active_model: currentModel,
      used_fallback: usedFallback,
      iteration: nextIter,
      worktree_dir: worktreeDir,
      branch: branchName,
      base_commit: baseCommit,
      editable_files: editableFiles,
      batch_mode: batchMode,
      batch_source: batchSource,
      batch_plan: batchPlan,
      current_batch_index: Math.min(totalBatches, doneInitially + 1),
      completed_batches: doneInitially,
      total_batches: totalBatches,
      repair_count: totalRepairs,
      lane_repair_attempts: laneRepairAttempts,
      lane_model_switches: laneModelSwitches,
      lane_attempt_seq: laneAttemptSeq,
      lane_guard_ok: laneGuardOk,
      lane_guard_failure_status: laneGuardFailureStatus,
      lane_last_failure_note: laneLastFailureNote,
      max_repair_per_batch: maxRepairPerBatch,
      model_switch_limit: maxModelSwitchPerBatch,
      checkpoint_resets: totalCheckpointResets,
      last_checkpoint_sha: lastCheckpointSha,
      repair_exhausted: false,
      batch_progress_file: isMultiBatch ? batchProgressRel : null,
      started_at: new Date().toISOString(),
      finished_at: null,
      last_error: null,
    });

    let lastSelfTestResult = { ran: false, cmd: null, exit_code: 0, timed_out: false, passed: true, log_file: null };
    let lastOp = null;
    let lastAudit;
    if (isMultiBatch && resumeMode) {
      lastAudit = auditWorktreeChanges(worktreeDir, baseCommit, editableFiles, frozenFiles);
      const initAuditErr = auditErrorOf(lastAudit);
      if (initAuditErr) return failOnAuditError(initAuditErr, 'resume-init');
    } else {
      lastAudit = { ok: true, error: null, audit_error: null, changed_files: [], valid_changes: [], modified_files: [], added_files: [], deleted_files: [], renamed_files: [], untracked_files: [], frozen_violations: [], ownership_violations: [], details: [] };
    }
    let lastSummary = '';
    const batchChangedBefore = new Set(lastAudit.changed_files.map(normPathKey));

    for (let bIdx = 0; bIdx < batchPlan.length; bIdx += 1) {
      const batch = batchPlan[bIdx];
      if (resumeMode && batch.status === 'DONE') {
        if (batch.session_id) currentSessionId = batch.session_id;
        continue;
      }

      const batchDir = isMultiBatch ? path.join(iterDir, 'batches', batch.id) : iterDir;
      fs.mkdirSync(batchDir, { recursive: true });
      batch.status = 'RUNNING';
      persist({
        current_batch_index: batch.index,
        completed_batches: batchPlan.filter((b) => b.status === 'DONE').length,
        batch_plan: batchPlan,
      });

      const hasResumeRecovery =
        resumeMode &&
        agentState.recovery_file &&
        fs.existsSync(path.resolve(repoCwd, agentState.recovery_file));
      let activePromptFile = hasResumeRecovery
        ? path.resolve(repoCwd, agentState.recovery_file)
        : (isMultiBatch && fs.existsSync(batchProgressAbs) && !currentSessionId ? batchProgressAbs : handoffPath);
      let promptMode = hasResumeRecovery ? 'recovery' : 'normal';
      let preservedDeltaFiles = [];
      let retryUsedForCurrentModel = false;
      let stepCount = 0;
      let batchCompleted = false;
      let batchSessionFallbackUsed = false;
      batch.repair_count = Number(batch.repair_count || 0);
      batch.model_switches = Number(batch.model_switches || 0);
      batch.attempt_seq = Number(batch.attempt_seq || 0);

      let firstSpawnInBatch = Boolean(preparedWorktree && bIdx === 0 && stepCount === 0);
      const maxStepsAllowed = DEFAULT_MAX_FALLBACK_STEPS + maxRepairPerBatch + 2;
      while (stepCount < maxStepsAllowed) {
        const budgetStop = checkBudgetExhausted(batch.id);
        if (budgetStop) return budgetStop;

        stepCount += 1;
        batch.attempt_seq += 1;
        const attemptSeq = batch.attempt_seq;
        persist({ batch_plan: batchPlan });
        if (!firstSpawnInBatch) applyWorktreeWriteProtection(worktreeDir, editableFiles);
        firstSpawnInBatch = false;

        // F-16: snapshot worktree state immediately before spawning so prose-only guard measures per-attempt delta.
        const preAttemptAudit = auditWorktreeChanges(worktreeDir, baseCommit, editableFiles, frozenFiles);
        const preAuditErr = auditErrorOf(preAttemptAudit);
        if (preAuditErr) return failOnAuditError(preAuditErr, `${batch.id}-pre`);
        const preAttemptSnap = snapshotWorktreeFiles(worktreeDir, preAttemptAudit.changed_files);

        // Pre-spawn guard: fail fast if active model is still inside an explicit FREE_QUOTA_EXHAUSTED cooldown.
        const liveReg = readModelRegistry(taskDir);
        const activeCd = liveReg?.cooldowns?.[currentModel];
        const cdUntilMs = activeCd?.cooldown_until ? Date.parse(activeCd.cooldown_until) : NaN;
        if (!forceOverride && activeCd?.category === 'FREE_QUOTA_EXHAUSTED' && Number.isFinite(cdUntilMs) && cdUntilMs > Date.now()) {
          const remMin = Math.max(1, Math.round((cdUntilMs - Date.now()) / 60_000));
          const cdReason = `Active model ${currentModel} is in shared FREE_QUOTA_EXHAUSTED cooldown (~${remMin}m remaining until ${activeCd.cooldown_until}).`;
          batch.status = 'FAILED';
          appendModelSwitchLog(agentDir, {
            state: FAILOVER_STATES.STOP_ESCALATION,
            event: 'FREE_QUOTA_COOLDOWN_SKIP',
            from: currentModel,
            to: 'stop',
            category: 'FREE_QUOTA_EXHAUSTED',
            reason: cdReason,
          });
          persist({
            status: 'STOP_ESCALATION',
            failover_state: FAILOVER_STATES.STOP_ESCALATION,
            active_model: currentModel,
            batch_plan: batchPlan,
            last_error: cdReason,
            last_category: 'FREE_QUOTA_EXHAUSTED',
            last_reason: cdReason,
            retry_after_ms: Math.max(0, cdUntilMs - Date.now()),
            reset_at: activeCd.cooldown_until,
            finished_at: new Date().toISOString(),
          });
          return { agent_id: agentId, status: 'STOP_ESCALATION', exitCode: 43, error: cdReason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
        }

        const args = [
          'run',
          '--standalone',
          '--format', 'json',
          '--auto',
          '--model', currentModel,
          ...(currentSessionId ? ['--session', currentSessionId] : []),
          '--file', activePromptFile,
          buildBatchInstruction(batch, promptMode, isMultiBatch && fs.existsSync(batchProgressAbs)),
        ];

        const res = await spawnBinaryAsync(opencodePath, args, worktreeDir, timeoutSec, stallTimeoutSec, {
          env: buildWorktreeShellEnv(repoCwd, worktreeDir),
          onHeartbeat: makeHeartbeatHandler(batch.id),
        });
        await ensureProcessDead(res.pid);
        recordUsage(res.stdout);

        const parsed = extractExecProgress(res.stdout);
        lastOp = parsed.recentTools.length > 0
          ? `${parsed.recentTools[parsed.recentTools.length - 1].tool}: ${parsed.recentTools[parsed.recentTools.length - 1].summary}`
          : (parsed.lastText ? parsed.lastText.slice(0, 100) : lastOp);
        if (parsed.lastText) lastSummary = parsed.lastText;

        const safeStdout = redactSecrets(res.stdout);
        const safeStderr = redactSecrets(res.stderr);
        fs.writeFileSync(path.join(batchDir, 'exec-report.jsonl'), safeStdout, 'utf8');
        fs.writeFileSync(path.join(batchDir, 'exec-stderr.log'), safeStderr, 'utf8');
        if (isMultiBatch) {
          fs.writeFileSync(path.join(iterDir, 'exec-report.jsonl'), safeStdout, 'utf8');
          fs.writeFileSync(path.join(iterDir, 'exec-stderr.log'), safeStderr, 'utf8');
        }

        // Always audit Git state right after the writer exits!
        const audit = auditWorktreeChanges(worktreeDir, baseCommit, editableFiles, frozenFiles);
        const postAuditErr = auditErrorOf(audit);
        if (postAuditErr) return failOnAuditError(postAuditErr, `${batch.id}-post`);
        lastAudit = audit;

        // Frozen / Ownership violations STOP lane immediately (never failover!)
        if (audit.frozen_violations.length > 0 || audit.ownership_violations.length > 0) {
          const isFrozen = audit.frozen_violations.length > 0;
          const status = isFrozen ? 'SCOPE_VIOLATION' : 'OWNERSHIP_VIOLATION';
          const reason = isFrozen
            ? `Frozen files violated: ${audit.frozen_violations.join(', ')}`
            : `Unauthorized ownership modification: ${audit.ownership_violations.join(', ')}`;
          batch.status = 'FAILED';
          appendModelSwitchLog(agentDir, {
            state: FAILOVER_STATES.STOP_ESCALATION,
            event: status,
            from: currentModel,
            to: 'stop',
            category: status,
            reason,
          });
          persist({
            status,
            active_model: currentModel,
            batch_plan: batchPlan,
            changed_files: audit.changed_files,
            frozen_violations: audit.frozen_violations,
            ownership_violations: audit.ownership_violations,
            last_operation: lastOp,
            last_error: reason,
            last_category: status,
            last_reason: reason,
            finished_at: new Date().toISOString(),
            history: [
              ...agentState.history,
              { model: currentModel, batch: batch.id, status, category: status, reason, changed_files: audit.changed_files, at: new Date().toISOString() },
            ],
          });
          return { agent_id: agentId, status, exitCode: 3, error: reason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
        }

        const cls = classifyAttemptFailure({
          status: res.status,
          timedOut: res.timedOut,
          stalled: res.stalled,
          signal: res.signal,
          stdout: res.stdout,
          stderr: res.stderr,
          parsedErrors: parsed.errors,
        });

        // Clean process exit for this batch
        if (!cls.failed) {
          const triggerBatchRepair = (failStatus, category, reason) => {
            if (batch.repair_count >= maxRepairPerBatch) {
              batch.status = 'FAILED';
              persist({
                status: failStatus,
                active_model: currentModel,
                batch_plan: batchPlan,
                repair_count: totalRepairs,
                repair_exhausted: true,
                session_id: parsed.sessionId || currentSessionId,
                changed_files: audit.changed_files,
                last_operation: lastOp,
                last_error: reason,
                last_category: category,
                last_reason: reason,
                finished_at: new Date().toISOString(),
                history: [
                  ...agentState.history,
                  { model: currentModel, batch: batch.id, status: failStatus, category, repair_exhausted: true, repair_count: batch.repair_count, reason, at: new Date().toISOString() },
                ],
              });
              return { stop: true, result: { agent_id: agentId, status: failStatus, exitCode: 1, error: reason, repair_exhausted: true, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost } };
            }
            batch.repair_count += 1;
            totalRepairs += 1;
            const repairPath = path.join(batchDir, `repair-${batch.repair_count}.md`);
            const deltaSection = buildBoundedDeltaContext(worktreeDir, lastCheckpointSha || baseCommit, batch.editable_files);
            fs.writeFileSync(
              repairPath,
              `# Repair Attempt ${batch.repair_count}/${maxRepairPerBatch} (${batch.id})\n\n- **Status:** \`${failStatus}\`\n- **Active Model:** \`${currentModel}\` (NO model switch)\n- **Editable Allowlist:** ${editableFiles.map((f) => `\`${f}\``).join(', ')}\n\n## Failure Details\n${reason}\n${deltaSection}\nFix ONLY the reported failure without reverting or duplicating valid completed changes.\n`,
              'utf8'
            );
            currentSessionId = parsed.sessionId || currentSessionId;
            activePromptFile = repairPath;
            promptMode = 'repair';
            persist({
              status: 'REPAIRING',
              batch_plan: batchPlan,
              repair_count: totalRepairs,
              session_id: currentSessionId,
              changed_files: audit.changed_files,
              last_operation: lastOp,
              last_category: category,
              last_reason: `Repair ${batch.repair_count}/${maxRepairPerBatch} (${batch.id}): ${reason}`,
              history: [
                ...agentState.history,
                { model: currentModel, batch: batch.id, status: 'REPAIRING', category, repair_attempt: batch.repair_count, reason, at: new Date().toISOString() },
              ],
            });
            return { stop: false };
          };

          const postAttemptSnap = snapshotWorktreeFiles(worktreeDir, audit.changed_files);
          const attemptDeltaFiles = diffWorktreeSnapshots(preAttemptSnap, postAttemptSnap);
          const effectiveChangedFiles =
            attemptDeltaFiles.length > 0
              ? attemptDeltaFiles
              : (promptMode === 'recovery_preserved' && preservedDeltaFiles.length > 0 ? preservedDeltaFiles : attemptDeltaFiles);
          const contract = validateCompletionContract({
            status: res.status,
            timedOut: res.timedOut,
            stalled: res.stalled,
            changedFiles: effectiveChangedFiles,
            allowNoChange: Boolean(allowNoChange),
          });
          if (!contract.complete) {
            const reason = 'Exit 0 produced prose only with zero file changes in this attempt — NOT READY (keeping active model).';
            const rep = triggerBatchRepair('INCOMPLETE_NO_CHANGES', contract.reason, reason);
            if (rep.stop) return rep.result;
            continue;
          }

          // Shift-Left Post-Batch Gates: syntax/JSON/Python + bounded cross-lane import scan (NO model fallback!)
          const guardRes = runCodeQualityGuards({
            worktreeDir,
            ownership,
            agentId,
            changedFiles: audit.changed_files,
            batchLabel: batch.id,
            syntaxCheck,
            crossLaneCheck,
          });
          if (!guardRes.ok) {
            const rep = triggerBatchRepair(guardRes.status, guardRes.status, guardRes.reason);
            if (rep.stop) return rep.result;
            continue;
          }

          // Optional per-batch self-test (only if explicitly defined on this batch)
          if (batch.self_test_cmd && batch.self_test_cmd.trim()) {
            const btRes = await spawnShellCommandAsync(batch.self_test_cmd.trim(), worktreeDir, timeoutSec, repoCwd);
            const btLog = path.join(batchDir, 'self-test.log');
            fs.writeFileSync(btLog, redactSecrets(`${btRes.stdout}${btRes.stderr ? `\n--- STDERR ---\n${btRes.stderr}` : ''}\n`), 'utf8');
            if (btRes.timedOut || btRes.status !== 0) {
              const reason = `Batch ${batch.id} self-test ${btRes.timedOut ? 'timed out' : `failed (exit ${btRes.status})`}: ${batch.self_test_cmd.trim()}`;
              const rep = triggerBatchRepair('SELF_TEST_FAILED', btRes.timedOut ? 'TIMEOUT' : 'SELF_TEST_FAILED', reason);
              if (rep.stop) {
                if (btRes.timedOut) rep.result.exitCode = 124;
                return rep.result;
              }
              continue;
            }
          }

          // Commit isolated worktree batch checkpoint (v3.5.0)!
          const ckpt = commitBatchCheckpoint(worktreeDir, taskId, agentId, batch.id, audit.valid_changes);
          if (ckpt.ok === false) {
            const ckptReason = `Failed to commit worktree batch checkpoint (${batch.id}): ${ckpt.error || 'git commit failed'}`;
            batch.status = 'FAILED';
            persist({
              status: 'CHECKPOINT_ERROR',
              batch_plan: batchPlan,
              last_error: ckptReason,
              last_category: 'CHECKPOINT_ERROR',
              last_reason: ckptReason,
              finished_at: new Date().toISOString(),
            });
            return { agent_id: agentId, status: 'CHECKPOINT_ERROR', exitCode: 1, error: ckptReason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
          }
          if (ckpt.sha) lastCheckpointSha = ckpt.sha;
          preservedDeltaFiles = [];

          // Mark batch DONE inside the same iteration (keep worktree & session_id intact!).
          currentSessionId = parsed.sessionId || currentSessionId;
          batch.status = 'DONE';
          batch.session_id = currentSessionId;
          batch.checkpoint_sha = lastCheckpointSha;
          const editableNormSet = new Set(batch.editable_files.map(normPathKey));
          batch.changed_files = audit.changed_files.filter((f) => !batchChangedBefore.has(normPathKey(f)) || editableNormSet.has(normPathKey(f)));
          batch.summary = parsed.lastText ? String(parsed.lastText).slice(0, 300) : null;
          batch.finished_at = new Date().toISOString();
          for (const f of audit.changed_files) batchChangedBefore.add(normPathKey(f));

          if (isMultiBatch) {
            writeBatchProgressMarkdown({
              taskDir,
              taskId,
              agentId,
              iteration: nextIter,
              worktreeDir,
              baseCommit,
              batchPlan,
              changedFiles: audit.changed_files,
              latestSummary: parsed.lastText,
            });
            publishPeerContext(taskDir, agentId, worktreeDir, baseCommit, audit, `${batch.label} DONE: ${parsed.lastText || ''}`);
          }

          const doneCount = batchPlan.filter((b) => b.status === 'DONE').length;
          persist({
            batch_plan: batchPlan,
            completed_batches: doneCount,
            current_batch_index: Math.min(totalBatches, doneCount + 1),
            repair_count: totalRepairs,
            last_checkpoint_sha: lastCheckpointSha,
            session_id: currentSessionId,
            changed_files: audit.changed_files,
            last_operation: lastOp,
            recovery_file: null,
            history: [
              ...agentState.history,
              ...(isMultiBatch ? [{
                model: currentModel,
                batch: batch.id,
                used_fallback: usedFallback,
                status: 'BATCH_DONE',
                checkpoint_sha: lastCheckpointSha,
                repair_count: batch.repair_count,
                changed_files: batch.changed_files,
                at: new Date().toISOString(),
              }] : []),
            ],
          });

          batchCompleted = true;
          break;
        }

        // Cross-model or cross-batch session resume incompatibility: retry immediately with null session & recovery/progress
        if (currentSessionId && !batchSessionFallbackUsed && isSessionResumeError(res.stdout, res.stderr, parsed.errors)) {
          batchSessionFallbackUsed = true;
          appendModelSwitchLog(agentDir, {
            state: FAILOVER_STATES.FALLBACK_ACTIVE,
            event: 'SESSION_RESUME_FALLBACK',
            from: currentModel,
            to: currentModel,
            category: 'SESSION_INCOMPATIBLE',
            reason: `Resuming ${agentId} (${batch.id}) on ${currentModel} without --session`,
          });
          currentSessionId = null;
          if (promptMode !== 'recovery' && isMultiBatch && fs.existsSync(batchProgressAbs)) {
            activePromptFile = batchProgressAbs;
          }
          continue;
        }

        // Non-operational errors NEVER switch model!
        if (!cls.operational) {
          batch.status = 'FAILED';
          persist({
            status: 'EXEC_ERROR',
            active_model: currentModel,
            batch_plan: batchPlan,
            session_id: parsed.sessionId || currentSessionId,
            changed_files: audit.changed_files,
            last_operation: lastOp,
            last_error: cls.reason,
            last_category: cls.category,
            last_reason: cls.reason,
            finished_at: new Date().toISOString(),
            history: [
              ...agentState.history,
              { model: currentModel, batch: batch.id, status: 'EXEC_ERROR', category: cls.category, reason: cls.reason, at: new Date().toISOString() },
            ],
          });
          return { agent_id: agentId, status: 'EXEC_ERROR', exitCode: res.status > 0 ? res.status : 1, error: cls.reason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
        }

        // Global authentication failure: STOP immediately, do NOT cycle the 9-model queue!
        if (cls.globalAuthFailure) {
          batch.status = 'FAILED';
          appendModelSwitchLog(agentDir, {
            state: FAILOVER_STATES.STOP_ESCALATION,
            event: 'GLOBAL_AUTH_FAILURE',
            from: currentModel,
            to: 'human',
            category: cls.category,
            reason: cls.reason,
          });
          persist({
            status: 'STOP_ESCALATION',
            failover_state: FAILOVER_STATES.STOP_ESCALATION,
            active_model: currentModel,
            batch_plan: batchPlan,
            changed_files: audit.changed_files,
            last_operation: lastOp,
            last_error: cls.reason,
            last_category: cls.category,
            last_reason: cls.reason,
            finished_at: new Date().toISOString(),
            history: [
              ...agentState.history,
              { model: currentModel, batch: batch.id, status: 'STOP_ESCALATION', category: cls.category, reason: cls.reason, at: new Date().toISOString() },
            ],
          });
          return { agent_id: agentId, status: 'STOP_ESCALATION', exitCode: 43, error: cls.reason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
        }

        // Fail-fast on shared free-tier quota exhaustion (retryAfterMs > 60s): 0 retries, 0 wasted switches!
        if (cls.freeQuotaExhausted || cls.category === 'FREE_QUOTA_EXHAUSTED') {
          await markSharedFreeModelsCooldown(taskDir, {
            failedModel: currentModel,
            rawRetryAfterMs: cls.rawRetryAfterMs,
            reason: cls.reason,
          });
          batch.status = 'FAILED';
          appendModelSwitchLog(agentDir, {
            state: FAILOVER_STATES.STOP_ESCALATION,
            event: 'FREE_QUOTA_EXHAUSTED',
            from: currentModel,
            to: 'stop',
            category: 'FREE_QUOTA_EXHAUSTED',
            reason: cls.reason,
          });
          persist({
            status: 'STOP_ESCALATION',
            failover_state: FAILOVER_STATES.STOP_ESCALATION,
            active_model: currentModel,
            batch_plan: batchPlan,
            changed_files: audit.changed_files,
            last_operation: lastOp,
            last_error: cls.reason,
            last_category: 'FREE_QUOTA_EXHAUSTED',
            last_reason: cls.reason,
            retry_after_ms: cls.rawRetryAfterMs || null,
            reset_at: cls.resetAt || null,
            finished_at: new Date().toISOString(),
            history: [
              ...agentState.history,
              { model: currentModel, batch: batch.id, status: 'FREE_QUOTA_EXHAUSTED', category: 'FREE_QUOTA_EXHAUSTED', retry_after_ms: cls.rawRetryAfterMs || null, reset_at: cls.resetAt || null, reason: cls.reason, at: new Date().toISOString() },
            ],
          });
          return { agent_id: agentId, status: 'STOP_ESCALATION', exitCode: 43, error: cls.reason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
        }

        // Bounded 1x retry on active model (TIMEOUT/STALL_TIMEOUT have maxRetries = 0)
        if (cls.maxRetries > 0 && !retryUsedForCurrentModel) {
          retryUsedForCurrentModel = true;
          totalRetries += 1;
          const delayMs = cls.freshSessionOnRetry
            ? 0
            : (cls.useRetryAfter
                ? extractRetryAfterMs(`${res.stderr}\n${parsed.errors.join('\n')}`, retryDelayMs)
                : retryDelayMs);
          const retryReason = `${agentId} (${batch.id}, ${currentModel}) ${cls.category} — retrying once (delay ${delayMs}ms)`;
          appendModelSwitchLog(agentDir, {
            state: FAILOVER_STATES.PRIMARY_RETRY,
            event: 'RETRY',
            from: currentModel,
            to: currentModel,
            category: cls.category,
            reason: retryReason,
          });
          persist({
            status: 'RETRYING',
            failover_state: FAILOVER_STATES.PRIMARY_RETRY,
            retry_count: totalRetries,
            batch_plan: batchPlan,
            changed_files: audit.changed_files,
            last_operation: lastOp,
            last_category: cls.category,
            last_reason: retryReason,
          });
          if (cls.freshSessionOnRetry) currentSessionId = null;
          else if (parsed.sessionId) currentSessionId = parsed.sessionId;
          await sleep(delayMs);
          continue;
        }

        // FAILOVER_CHECKPOINT: enforce v3.0 per-batch model_switch cap (3/batch) before reserving next model!
        if (batch.model_switches >= maxModelSwitchPerBatch) {
          batch.status = 'FAILED';
          const switchCapReason = `${agentId} (${batch.id}) reached model_switch limit (${maxModelSwitchPerBatch}/${maxModelSwitchPerBatch}) after ${currentModel} (${cls.category}: ${cls.reason})`;
          appendModelSwitchLog(agentDir, {
            state: FAILOVER_STATES.STOP_ESCALATION,
            event: 'MODEL_SWITCH_LIMIT_REACHED',
            from: currentModel,
            to: 'stop',
            category: cls.category,
            reason: switchCapReason,
          });
          persist({
            status: 'MODEL_SWITCH_LIMIT_REACHED',
            failover_state: FAILOVER_STATES.STOP_ESCALATION,
            active_model: currentModel,
            batch_plan: batchPlan,
            changed_files: audit.changed_files,
            last_operation: lastOp,
            last_error: switchCapReason,
            last_category: 'MODEL_SWITCH_LIMIT_REACHED',
            last_reason: switchCapReason,
            finished_at: new Date().toISOString(),
            history: [
              ...agentState.history,
              { model: currentModel, batch: batch.id, status: 'MODEL_SWITCH_LIMIT_REACHED', category: cls.category, model_switches: batch.model_switches, reason: switchCapReason, at: new Date().toISOString() },
            ],
          });
          return { agent_id: agentId, status: 'MODEL_SWITCH_LIMIT_REACHED', exitCode: 43, error: switchCapReason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
        }

        fs.writeFileSync(path.join(batchDir, `exec-report-${attemptSeq}.jsonl`), redactSecrets(res.stdout), 'utf8');
        fs.writeFileSync(path.join(batchDir, `exec-stderr-${attemptSeq}.log`), redactSecrets(res.stderr), 'utf8');

        // v3.6.0: Smart Timeout Preservation — preserve ONLY valid new attempt edits that pass syntax/allowlist checks; reset otherwise!
        const timeoutDeltaFiles = diffWorktreeSnapshots(preAttemptSnap, snapshotWorktreeFiles(worktreeDir, audit.changed_files));
        const resetInfo = evaluateSmartTimeoutReset({
          worktreeDir,
          checkpointSha: lastCheckpointSha,
          audit,
          deltaFiles: timeoutDeltaFiles,
          batchDir,
          stepTag: String(attemptSeq),
          editableFiles,
          category: cls.category,
          syntaxCheck,
        });
        if (resetInfo.reset) totalCheckpointResets += 1;
        preservedDeltaFiles = resetInfo.preserved ? [...resetInfo.preservedFiles] : [];

        // F-22: re-snapshot git status/diff/audit AFTER reset so recovery.md matches actual worktree state!
        let recoveryAudit = audit;
        if (resetInfo.reset) {
          const postResetAudit = auditWorktreeChanges(worktreeDir, baseCommit, editableFiles, frozenFiles);
          const postResetErr = auditErrorOf(postResetAudit);
          if (postResetErr) return failOnAuditError(postResetErr, `${batch.id}-post-reset`);
          recoveryAudit = postResetAudit;
          lastAudit = postResetAudit;
        }
        const gitStatusRes = runGit(worktreeDir, ['status', '--short', '--untracked-files=all'], { trim: false });
        const gitDiffStatRes = runGit(worktreeDir, ['diff', '--stat', lastCheckpointSha]);

        const reservation = await reserveNextFallbackModel(taskDir, agentId, {
          failedModel: currentModel,
          failureCategory: cls.category,
          failureReason: cls.reason,
        });

        const recoveryPath = path.join(iterDir, 'recovery.md');
        const recoveryRel = `.duo-loop/${taskId}/${agentId}/iter-${pad2(nextIter)}/recovery.md`;
        const prevModel = currentModel;
        const nextModelLabel = reservation.ok ? reservation.model : 'QUEUE_EXHAUSTED';
        const displayedSwitchNum = reservation.ok ? batch.model_switches + 1 : batch.model_switches;

        if (isMultiBatch) {
          writeBatchProgressMarkdown({
            taskDir,
            taskId,
            agentId,
            iteration: nextIter,
            worktreeDir,
            baseCommit,
            batchPlan,
            changedFiles: recoveryAudit.changed_files,
            latestSummary: `Failover during ${batch.id} (${cls.category}) from ${prevModel}`,
          });
        }

        const recoveryMdRaw = buildRecoveryMarkdown({
          taskId,
          agentId,
          iteration: nextIter,
          primaryModel: prevModel,
          fallbackModel: nextModelLabel,
          failureCategory: cls.category,
          failureReason: cls.reason,
          retryCount: retryUsedForCurrentModel ? 1 : 0,
          sessionId: parsed.sessionId || currentSessionId,
          worktreeDir,
          branch: branchName,
          editableFiles,
          frozenFiles,
          handoffPath,
          specPath: path.join(taskDir, 'spec.md'),
          ownershipPath: path.join(taskDir, 'ownership.json'),
          interfacesPath: fs.existsSync(interfacesPath) ? interfacesPath : null,
          peerContextPath: fs.existsSync(peerContextPath) ? peerContextPath : null,
          gitStatusShort: gitStatusRes.ok ? gitStatusRes.stdout : '',
          gitDiffStat: gitDiffStatRes.ok ? gitDiffStatRes.stdout : '',
          changedFiles: recoveryAudit.changed_files,
          newFiles: recoveryAudit.untracked_files,
          deletedFiles: recoveryAudit.deleted_files,
          progress: parsed,
        });
        const recoveryMd = buildPostResetRecoveryText(recoveryMdRaw, resetInfo, lastCheckpointSha);
        const warnText = resetInfo.warnings?.length ? `\n- **Reset Warnings:** ${resetInfo.warnings.join(' | ')}` : '';
        const errText = resetInfo.error ? `\n- **Reset Error:** ${resetInfo.error}` : '';
        const extraBatchNote = (isMultiBatch ? `\n## Sub-Batch Context\n- **Active Batch:** \`${batch.id}\` (${batch.label})\n- **Batch Files:** ${batch.editable_files.map((f) => `\`${f}\``).join(', ')}\n- **Batch Progress File:** \`${batchProgressRel}\`\n` : '')
          + `\n## Checkpoint Status (v3.6.0)\n- **Last Committed Checkpoint SHA:** \`${lastCheckpointSha}\`\n- **Reset Performed:** \`${resetInfo.reset}\`\n- **Smart Timeout Preserved:** \`${Boolean(resetInfo.preserved)}\`${resetInfo.patchFile ? `\n- **Saved Failed Patch:** \`${resetInfo.patchFile}\`` : ''}${resetInfo.archivedUntrackedDir ? `\n- **Archived Untracked Files:** \`${resetInfo.archivedUntrackedDir}\`` : ''}${errText}${warnText}\n- **Batch Model Switches:** \`${displayedSwitchNum}/${maxModelSwitchPerBatch}\`\n`;
        fs.writeFileSync(recoveryPath, recoveryMd + extraBatchNote, 'utf8');
        if (isMultiBatch) {
          fs.writeFileSync(path.join(batchDir, 'recovery.md'), recoveryMd + extraBatchNote, 'utf8');
        }
        publishPeerContext(taskDir, agentId, worktreeDir, baseCommit, recoveryAudit, `Failover checkpoint (${cls.category}) from ${prevModel}`);

        if (!reservation.ok) {
          batch.status = 'FAILED';
          const stopReason = `${agentId} exhausted shared fallback queue after ${prevModel} (${cls.category}: ${cls.reason})`;
          appendModelSwitchLog(agentDir, {
            state: FAILOVER_STATES.STOP_ESCALATION,
            event: 'QUEUE_EXHAUSTED',
            from: prevModel,
            to: 'none',
            category: cls.category,
            reason: stopReason,
          });
          persist({
            status: 'STOP_ESCALATION',
            failover_state: FAILOVER_STATES.STOP_ESCALATION,
            active_model: prevModel,
            batch_plan: batchPlan,
            changed_files: recoveryAudit.changed_files,
            last_operation: lastOp,
            last_error: stopReason,
            last_category: cls.category,
            last_reason: stopReason,
            recovery_file: recoveryRel,
            finished_at: new Date().toISOString(),
            history: [
              ...agentState.history,
              { model: prevModel, batch: batch.id, status: 'QUEUE_EXHAUSTED', category: cls.category, reason: stopReason, at: new Date().toISOString() },
            ],
          });
          return { agent_id: agentId, status: 'STOP_ESCALATION', exitCode: 43, error: stopReason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
        }

        // Transition to FALLBACK_ACTIVE in the SAME lane, SAME worktree, SAME batch, SAME ownership!
        totalFailovers += 1;
        batch.model_switches += 1;
        usedFallback = true;
        currentModel = reservation.model;
        currentSessionId = (cls.category === 'CONTEXT_OVERFLOW' || resetInfo.reset || resetInfo.preserved) ? null : (parsed.sessionId || currentSessionId);
        activePromptFile = recoveryPath;
        promptMode = resetInfo.preserved ? 'recovery_preserved' : 'recovery';
        retryUsedForCurrentModel = false;
        batchSessionFallbackUsed = false;

        const switchReason = `${prevModel} ${cls.category}${cls.maxRetries > 0 ? ' -> retry exhausted' : ''}${resetInfo.preserved ? ' -> smart preserve valid edits' : (resetInfo.reset ? ' -> checkpoint reset' : '')} -> ${currentModel} activated (${batch.model_switches}/${maxModelSwitchPerBatch})`;
        appendModelSwitchLog(agentDir, {
          state: FAILOVER_STATES.FALLBACK_ACTIVE,
          event: 'FAILOVER_ACTIVATED',
          from: prevModel,
          to: currentModel,
          category: cls.category,
          reason: switchReason,
        });
        persist({
          status: 'FALLBACK_ACTIVE',
          failover_state: FAILOVER_STATES.FALLBACK_ACTIVE,
          active_model: currentModel,
          used_fallback: true,
          retry_count: totalRetries,
          failover_count: totalFailovers,
          checkpoint_resets: totalCheckpointResets,
          last_checkpoint_sha: lastCheckpointSha,
          batch_plan: batchPlan,
          session_id: currentSessionId,
          changed_files: recoveryAudit.changed_files,
          last_operation: lastOp,
          last_category: cls.category,
          last_reason: switchReason,
          recovery_file: recoveryRel,
          history: [
            ...agentState.history,
            { model: prevModel, batch: batch.id, status: 'FAILOVER_FROM', category: cls.category, reason: switchReason, next_model: currentModel, at: new Date().toISOString() },
          ],
        });
      }

      if (!batchCompleted) {
        batch.status = 'FAILED';
        const limitReason = `${agentId} (${batch.id}) exceeded max fallback steps (${maxStepsAllowed})`;
        persist({ status: 'STOP_ESCALATION', failover_state: FAILOVER_STATES.STOP_ESCALATION, batch_plan: batchPlan, last_error: limitReason, finished_at: new Date().toISOString() });
        return { agent_id: agentId, status: 'STOP_ESCALATION', exitCode: 43, error: limitReason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
      }
    }

    // All batches completed -> run lane self-test gate with up to maxRepairPerBatch repairs on active model (NO model switch!)
    const selfTestCmd = laneSelfTests?.[agentId] || laneOwnership.self_test_cmd || '';
    if (selfTestCmd && selfTestCmd.trim()) {
      const selfTestLogPath = path.join(iterDir, 'self-test.log');
      while (true) {
        const stRes = await spawnShellCommandAsync(selfTestCmd.trim(), worktreeDir, timeoutSec, repoCwd);
        const stCombined = redactSecrets(
          stRes.stderr
            ? `${stRes.stdout}${stRes.stdout && !stRes.stdout.endsWith('\n') ? '\n' : ''}\n--- STDERR ---\n${stRes.stderr}\n`
            : stRes.stdout
        );
        fs.writeFileSync(selfTestLogPath, stCombined || `(no output, exit_code=${stRes.status})\n`, 'utf8');
        lastSelfTestResult = {
          ran: true,
          cmd: selfTestCmd.trim(),
          exit_code: stRes.status,
          timed_out: stRes.timedOut,
          passed: !stRes.timedOut && stRes.status === 0,
          guard_ok: laneGuardOk,
          repair_attempts: laneRepairAttempts,
          log_file: selfTestLogPath,
        };
        // F-15(2): never mark READY if the last repair failed quality/prose-only guards!
        if (lastSelfTestResult.passed && laneGuardOk) break;

        if (laneRepairAttempts >= maxRepairPerBatch) {
          const failStatus = (!laneGuardOk && laneGuardFailureStatus) ? laneGuardFailureStatus : 'SELF_TEST_FAILED';
          const exitCode = (!laneGuardOk && laneGuardFailureStatus) ? 1 : (stRes.timedOut ? 124 : 1);
          const reason = (!laneGuardOk && laneLastFailureNote)
            ? `Per-lane repair gate failed after ${laneRepairAttempts} repair(s): ${laneLastFailureNote}`
            : `Per-lane self-test ${stRes.timedOut ? 'timed out' : `failed (exit ${stRes.status})`} after ${laneRepairAttempts} repair(s): ${selfTestCmd.trim()}${laneLastFailureNote ? ` (${laneLastFailureNote})` : ''}`;
          persist({
            status: failStatus,
            active_model: currentModel,
            batch_plan: batchPlan,
            completed_batches: batchPlan.filter((b) => b.status === 'DONE').length,
            repair_count: totalRepairs,
            lane_repair_attempts: laneRepairAttempts,
            lane_model_switches: laneModelSwitches,
            lane_attempt_seq: laneAttemptSeq,
            lane_guard_ok: laneGuardOk,
            lane_guard_failure_status: laneGuardFailureStatus,
            lane_last_failure_note: laneLastFailureNote,
            repair_exhausted: true,
            session_id: currentSessionId,
            changed_files: lastAudit.changed_files,
            self_test: lastSelfTestResult,
            last_operation: lastOp,
            last_error: reason,
            last_category: failStatus,
            last_reason: reason,
            finished_at: new Date().toISOString(),
            history: [
              ...agentState.history,
              { model: currentModel, status: failStatus, category: failStatus, repair_exhausted: true, repair_attempts: laneRepairAttempts, reason, at: new Date().toISOString() },
            ],
          });
          return { agent_id: agentId, status: failStatus, exitCode, error: reason, repair_exhausted: true, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
        }

        const stBudgetStop = checkBudgetExhausted('self-test-repair');
        if (stBudgetStop) return stBudgetStop;

        laneRepairAttempts += 1;
        totalRepairs += 1;
        const stRepairPath = path.join(iterDir, `self-test-repair-${laneRepairAttempts}.md`);
        const stHeaderReason = (!laneGuardOk && laneLastFailureNote)
          ? `Prior repair gate failed (${laneGuardFailureStatus || 'GUARD_ERROR'}): ${laneLastFailureNote}`
          : `Self-test ${stRes.timedOut ? 'timed out' : `exited ${stRes.status}`}`;
        const stDeltaSection = buildBoundedDeltaContext(worktreeDir, lastCheckpointSha || baseCommit, editableFiles);
        fs.writeFileSync(
          stRepairPath,
          `# Lane Self-Test Repair ${laneRepairAttempts}/${maxRepairPerBatch} (${agentId})\n\n- **Command:** \`${selfTestCmd.trim()}\` (exit \`${stRes.status}\`)\n- **Failure:** ${stHeaderReason}\n- **Active Model:** \`${currentModel}\` (NO model switch)\n- **Editable Allowlist:** ${editableFiles.map((f) => `\`${f}\``).join(', ')}\n${laneLastFailureNote ? `\n## Prior Gate Notice\n${laneLastFailureNote}\n` : ''}${stDeltaSection}\n## Log Tail\n\`\`\`\n${String(stCombined || '').slice(-4000)}\n\`\`\`\n`,
          'utf8'
        );
        persist({
          status: 'REPAIRING',
          repair_count: totalRepairs,
          lane_repair_attempts: laneRepairAttempts,
          lane_model_switches: laneModelSwitches,
          lane_attempt_seq: laneAttemptSeq,
          lane_guard_ok: laneGuardOk,
          lane_guard_failure_status: laneGuardFailureStatus,
          lane_last_failure_note: laneLastFailureNote,
          last_category: (!laneGuardOk && laneGuardFailureStatus) ? laneGuardFailureStatus : 'SELF_TEST_FAILED',
          last_reason: `Lane self-test repair ${laneRepairAttempts}/${maxRepairPerBatch}`,
        });

        let activeRepairPrompt = stRepairPath;
        let laneRetryUsedForCurrentModel = false;
        let laneSessionFallbackUsed = false;
        let repPreservedDeltaFiles = [];
        let laneOpStep = 0;
        const maxLaneOpSteps = DEFAULT_MAX_FALLBACK_STEPS + 2;
        let repairAttemptDone = false;

        while (laneOpStep < maxLaneOpSteps) {
          const opBudgetStop = checkBudgetExhausted(`self-test-repair-${laneRepairAttempts}`);
          if (opBudgetStop) return opBudgetStop;

          // Pre-spawn guard: fail fast if active model is still inside an explicit FREE_QUOTA_EXHAUSTED cooldown.
          const liveRegRep = readModelRegistry(taskDir);
          const activeCdRep = liveRegRep?.cooldowns?.[currentModel];
          const cdUntilMsRep = activeCdRep?.cooldown_until ? Date.parse(activeCdRep.cooldown_until) : NaN;
          if (!forceOverride && activeCdRep?.category === 'FREE_QUOTA_EXHAUSTED' && Number.isFinite(cdUntilMsRep) && cdUntilMsRep > Date.now()) {
            const remMin = Math.max(1, Math.round((cdUntilMsRep - Date.now()) / 60_000));
            const cdReason = `Active model ${currentModel} is in shared FREE_QUOTA_EXHAUSTED cooldown (~${remMin}m remaining until ${activeCdRep.cooldown_until}).`;
            appendModelSwitchLog(agentDir, {
              state: FAILOVER_STATES.STOP_ESCALATION,
              event: 'FREE_QUOTA_COOLDOWN_SKIP',
              from: currentModel,
              to: 'stop',
              category: 'FREE_QUOTA_EXHAUSTED',
              reason: cdReason,
            });
            persist({
              status: 'STOP_ESCALATION',
              failover_state: FAILOVER_STATES.STOP_ESCALATION,
              active_model: currentModel,
              lane_repair_attempts: laneRepairAttempts,
              lane_model_switches: laneModelSwitches,
              last_error: cdReason,
              last_category: 'FREE_QUOTA_EXHAUSTED',
              last_reason: cdReason,
              retry_after_ms: Math.max(0, cdUntilMsRep - Date.now()),
              reset_at: activeCdRep.cooldown_until,
              finished_at: new Date().toISOString(),
            });
            return { agent_id: agentId, status: 'STOP_ESCALATION', exitCode: 43, error: cdReason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
          }

          laneOpStep += 1;
          laneAttemptSeq += 1;
          const stSeq = laneAttemptSeq;
          persist({ lane_attempt_seq: laneAttemptSeq });

          applyWorktreeWriteProtection(worktreeDir, editableFiles);
          const preRepAudit = auditWorktreeChanges(worktreeDir, baseCommit, editableFiles, frozenFiles);
          const preRepAuditErr = auditErrorOf(preRepAudit);
          if (preRepAuditErr) return failOnAuditError(preRepAuditErr, `self-test-repair-${laneRepairAttempts}-pre`);
          const preRepSnap = snapshotWorktreeFiles(worktreeDir, preRepAudit.changed_files);

          const repairArgs = [
            'run', '--standalone', '--format', 'json', '--auto',
            '--model', currentModel,
            ...(currentSessionId ? ['--session', currentSessionId] : []),
            '--file', activeRepairPrompt,
            `REPAIR LANE SELF-TEST ${laneRepairAttempts}/${maxRepairPerBatch} for ${taskId} / ${agentId} on SAME active model (${currentModel}). Fix ONLY the failing self-test/gate within your immutable Editable Allowlist: [${editableFiles.join(', ')}].`,
          ];
          const repRes = await spawnBinaryAsync(opencodePath, repairArgs, worktreeDir, timeoutSec, stallTimeoutSec, {
            env: buildWorktreeShellEnv(repoCwd, worktreeDir),
            onHeartbeat: makeHeartbeatHandler(`self-test-repair-${laneRepairAttempts}`),
          });
          await ensureProcessDead(repRes.pid);
          recordUsage(repRes.stdout);

          fs.writeFileSync(path.join(iterDir, `st-exec-report-${stSeq}.jsonl`), redactSecrets(repRes.stdout), 'utf8');
          fs.writeFileSync(path.join(iterDir, `st-exec-stderr-${stSeq}.log`), redactSecrets(repRes.stderr), 'utf8');

          const repParsed = extractExecProgress(repRes.stdout);
          if (repParsed.sessionId) currentSessionId = repParsed.sessionId;
          const repAudit = auditWorktreeChanges(worktreeDir, baseCommit, editableFiles, frozenFiles);
          const repAuditErr = auditErrorOf(repAudit);
          if (repAuditErr) return failOnAuditError(repAuditErr, `self-test-repair-${laneRepairAttempts}-post`);
          lastAudit = repAudit;

          if (repAudit.frozen_violations.length > 0 || repAudit.ownership_violations.length > 0) {
            const isFrozen = repAudit.frozen_violations.length > 0;
            const vStatus = isFrozen ? 'SCOPE_VIOLATION' : 'OWNERSHIP_VIOLATION';
            const vReason = isFrozen
              ? `Frozen files violated during self-test repair: ${repAudit.frozen_violations.join(', ')}`
              : `Unauthorized ownership modification during self-test repair: ${repAudit.ownership_violations.join(', ')}`;
            persist({ status: vStatus, last_error: vReason, frozen_violations: repAudit.frozen_violations, ownership_violations: repAudit.ownership_violations, finished_at: new Date().toISOString() });
            return { agent_id: agentId, status: vStatus, exitCode: 3, error: vReason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
          }

          const repCls = classifyAttemptFailure({
            status: repRes.status,
            timedOut: repRes.timedOut,
            stalled: repRes.stalled,
            signal: repRes.signal,
            stdout: repRes.stdout,
            stderr: repRes.stderr,
            parsedErrors: repParsed.errors,
          });

          if (repCls.failed) {
            if (currentSessionId && !laneSessionFallbackUsed && isSessionResumeError(repRes.stdout, repRes.stderr, repParsed.errors)) {
              laneSessionFallbackUsed = true;
              appendModelSwitchLog(agentDir, {
                state: FAILOVER_STATES.FALLBACK_ACTIVE,
                event: 'SESSION_RESUME_FALLBACK',
                from: currentModel,
                to: currentModel,
                category: 'SESSION_INCOMPATIBLE',
                reason: `Resuming ${agentId} (self-test-repair-${laneRepairAttempts}) on ${currentModel} without --session`,
              });
              currentSessionId = null;
              continue;
            }

            // F-15(3): non-operational failures abort immediately instead of calling commitBatchCheckpoint!
            if (!repCls.operational) {
              persist({
                status: 'EXEC_ERROR',
                active_model: currentModel,
                lane_repair_attempts: laneRepairAttempts,
                lane_model_switches: laneModelSwitches,
                lane_attempt_seq: laneAttemptSeq,
                session_id: currentSessionId,
                changed_files: repAudit.changed_files,
                last_error: repCls.reason,
                last_category: repCls.category,
                last_reason: repCls.reason,
                finished_at: new Date().toISOString(),
                history: [
                  ...agentState.history,
                  { model: currentModel, status: 'EXEC_ERROR', category: repCls.category, reason: repCls.reason, at: new Date().toISOString() },
                ],
              });
              return { agent_id: agentId, status: 'EXEC_ERROR', exitCode: repRes.status > 0 ? repRes.status : 1, error: repCls.reason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
            }

            if (repCls.globalAuthFailure) {
              appendModelSwitchLog(agentDir, {
                state: FAILOVER_STATES.STOP_ESCALATION,
                event: 'GLOBAL_AUTH_FAILURE',
                from: currentModel,
                to: 'human',
                category: repCls.category,
                reason: repCls.reason,
              });
              persist({
                status: 'STOP_ESCALATION',
                failover_state: FAILOVER_STATES.STOP_ESCALATION,
                active_model: currentModel,
                lane_repair_attempts: laneRepairAttempts,
                lane_model_switches: laneModelSwitches,
                last_error: repCls.reason,
                last_category: repCls.category,
                last_reason: repCls.reason,
                finished_at: new Date().toISOString(),
              });
              return { agent_id: agentId, status: 'STOP_ESCALATION', exitCode: 43, error: repCls.reason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
            }

            if (repCls.freeQuotaExhausted || repCls.category === 'FREE_QUOTA_EXHAUSTED') {
              await markSharedFreeModelsCooldown(taskDir, {
                failedModel: currentModel,
                rawRetryAfterMs: repCls.rawRetryAfterMs,
                reason: repCls.reason,
              });
              appendModelSwitchLog(agentDir, {
                state: FAILOVER_STATES.STOP_ESCALATION,
                event: 'FREE_QUOTA_EXHAUSTED',
                from: currentModel,
                to: 'stop',
                category: 'FREE_QUOTA_EXHAUSTED',
                reason: repCls.reason,
              });
              persist({
                status: 'STOP_ESCALATION',
                failover_state: FAILOVER_STATES.STOP_ESCALATION,
                active_model: currentModel,
                lane_repair_attempts: laneRepairAttempts,
                lane_model_switches: laneModelSwitches,
                last_error: repCls.reason,
                last_category: 'FREE_QUOTA_EXHAUSTED',
                last_reason: repCls.reason,
                retry_after_ms: repCls.rawRetryAfterMs || null,
                reset_at: repCls.resetAt || null,
                finished_at: new Date().toISOString(),
              });
              return { agent_id: agentId, status: 'STOP_ESCALATION', exitCode: 43, error: repCls.reason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
            }

            // F-15(4): bounded 1x retry on active model before switching.
            if (repCls.maxRetries > 0 && !laneRetryUsedForCurrentModel) {
              laneRetryUsedForCurrentModel = true;
              totalRetries += 1;
              const delayMs = repCls.freshSessionOnRetry
                ? 0
                : (repCls.useRetryAfter
                    ? extractRetryAfterMs(`${repRes.stderr}\n${repParsed.errors.join('\n')}`, retryDelayMs)
                    : retryDelayMs);
              const retryReason = `${agentId} (self-test-repair-${laneRepairAttempts}, ${currentModel}) ${repCls.category} — retrying once (delay ${delayMs}ms)`;
              appendModelSwitchLog(agentDir, {
                state: FAILOVER_STATES.PRIMARY_RETRY,
                event: 'RETRY',
                from: currentModel,
                to: currentModel,
                category: repCls.category,
                reason: retryReason,
              });
              persist({
                status: 'RETRYING',
                failover_state: FAILOVER_STATES.PRIMARY_RETRY,
                retry_count: totalRetries,
                lane_repair_attempts: laneRepairAttempts,
                lane_model_switches: laneModelSwitches,
                last_category: repCls.category,
                last_reason: retryReason,
              });
              if (repCls.freshSessionOnRetry) currentSessionId = null;
              await sleep(delayMs);
              continue;
            }

            // F-15(1): enforce model_switch cap during lane self-test repair loop!
            if (laneModelSwitches >= maxModelSwitchPerBatch) {
              const switchCapReason = `${agentId} (self-test-repair) reached model_switch limit (${maxModelSwitchPerBatch}/${maxModelSwitchPerBatch}) after ${currentModel} (${repCls.category}: ${repCls.reason})`;
              appendModelSwitchLog(agentDir, {
                state: FAILOVER_STATES.STOP_ESCALATION,
                event: 'MODEL_SWITCH_LIMIT_REACHED',
                from: currentModel,
                to: 'stop',
                category: repCls.category,
                reason: switchCapReason,
              });
              persist({
                status: 'MODEL_SWITCH_LIMIT_REACHED',
                failover_state: FAILOVER_STATES.STOP_ESCALATION,
                active_model: currentModel,
                lane_repair_attempts: laneRepairAttempts,
                lane_model_switches: laneModelSwitches,
                last_error: switchCapReason,
                last_category: 'MODEL_SWITCH_LIMIT_REACHED',
                last_reason: switchCapReason,
                finished_at: new Date().toISOString(),
              });
              return { agent_id: agentId, status: 'MODEL_SWITCH_LIMIT_REACHED', exitCode: 43, error: switchCapReason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
            }

            const repTimeoutDelta = diffWorktreeSnapshots(preRepSnap, snapshotWorktreeFiles(worktreeDir, repAudit.changed_files));
            const resetInfo = evaluateSmartTimeoutReset({
              worktreeDir,
              checkpointSha: lastCheckpointSha,
              audit: repAudit,
              deltaFiles: repTimeoutDelta,
              batchDir: iterDir,
              stepTag: `st-${stSeq}`,
              editableFiles,
              category: repCls.category,
              syntaxCheck,
            });
            if (resetInfo.reset) totalCheckpointResets += 1;
            repPreservedDeltaFiles = resetInfo.preserved ? [...resetInfo.preservedFiles] : [];

            let recoveryAudit = repAudit;
            if (resetInfo.reset) {
              const postResetAudit = auditWorktreeChanges(worktreeDir, baseCommit, editableFiles, frozenFiles);
              const postResetErr = auditErrorOf(postResetAudit);
              if (postResetErr) return failOnAuditError(postResetErr, `self-test-repair-${laneRepairAttempts}-post-reset`);
              recoveryAudit = postResetAudit;
              lastAudit = postResetAudit;
            }
            const gitStatusRes = runGit(worktreeDir, ['status', '--short', '--untracked-files=all'], { trim: false });
            const gitDiffStatRes = runGit(worktreeDir, ['diff', '--stat', lastCheckpointSha]);

            const reservation = await reserveNextFallbackModel(taskDir, agentId, {
              failedModel: currentModel,
              failureCategory: repCls.category,
              failureReason: repCls.reason,
            });
            const prevM = currentModel;
            const recoveryPath = path.join(iterDir, 'recovery.md');
            const recoveryRel = `.duo-loop/${taskId}/${agentId}/iter-${pad2(nextIter)}/recovery.md`;
            const nextSwitchDisplay = reservation.ok ? laneModelSwitches + 1 : laneModelSwitches;
            const recoveryMdRaw = buildRecoveryMarkdown({
              taskId,
              agentId,
              iteration: nextIter,
              primaryModel: prevM,
              fallbackModel: reservation.ok ? reservation.model : 'QUEUE_EXHAUSTED',
              failureCategory: repCls.category,
              failureReason: repCls.reason,
              retryCount: laneRetryUsedForCurrentModel ? 1 : 0,
              sessionId: currentSessionId,
              worktreeDir,
              branch: branchName,
              editableFiles,
              frozenFiles,
              handoffPath: stRepairPath,
              specPath: path.join(taskDir, 'spec.md'),
              ownershipPath: path.join(taskDir, 'ownership.json'),
              interfacesPath: fs.existsSync(interfacesPath) ? interfacesPath : null,
              peerContextPath: fs.existsSync(peerContextPath) ? peerContextPath : null,
              gitStatusShort: gitStatusRes.ok ? gitStatusRes.stdout : '',
              gitDiffStat: gitDiffStatRes.ok ? gitDiffStatRes.stdout : '',
              changedFiles: recoveryAudit.changed_files,
              newFiles: recoveryAudit.untracked_files,
              deletedFiles: recoveryAudit.deleted_files,
              progress: repParsed,
            });
            const recoveryMd = buildPostResetRecoveryText(recoveryMdRaw, resetInfo, lastCheckpointSha);
            fs.writeFileSync(
              recoveryPath,
              `${recoveryMd}\n## Self-Test Repair Context (v3.6.0)\n- **Command:** \`${selfTestCmd.trim()}\`\n- **Reset Performed:** \`${resetInfo.reset}\`\n- **Smart Timeout Preserved:** \`${Boolean(resetInfo.preserved)}\`\n- **Lane Model Switches:** \`${nextSwitchDisplay}/${maxModelSwitchPerBatch}\`\n`,
              'utf8'
            );

            if (!reservation.ok) {
              const qErr = `${agentId} queue exhausted during self-test repair (${repCls.category}: ${repCls.reason})`;
              appendModelSwitchLog(agentDir, {
                state: FAILOVER_STATES.STOP_ESCALATION,
                event: 'QUEUE_EXHAUSTED',
                from: prevM,
                to: 'none',
                category: repCls.category,
                reason: qErr,
              });
              persist({
                status: 'STOP_ESCALATION',
                failover_state: FAILOVER_STATES.STOP_ESCALATION,
                active_model: prevM,
                lane_repair_attempts: laneRepairAttempts,
                lane_model_switches: laneModelSwitches,
                checkpoint_resets: totalCheckpointResets,
                recovery_file: recoveryRel,
                last_error: qErr,
                last_category: repCls.category,
                last_reason: qErr,
                finished_at: new Date().toISOString(),
              });
              return { agent_id: agentId, status: 'STOP_ESCALATION', exitCode: 43, error: qErr, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
            }

            currentModel = reservation.model;
            if (repCls.category === 'CONTEXT_OVERFLOW' || resetInfo.reset || resetInfo.preserved) currentSessionId = null;
            usedFallback = true;
            totalFailovers += 1;
            laneModelSwitches += 1;
            laneRetryUsedForCurrentModel = false;
            laneSessionFallbackUsed = false;
            activeRepairPrompt = recoveryPath;
            laneLastFailureNote = `Operational failover during self-test repair: ${prevM} (${repCls.category}) -> ${currentModel} (${laneModelSwitches}/${maxModelSwitchPerBatch})`;
            appendModelSwitchLog(agentDir, {
              state: FAILOVER_STATES.FALLBACK_ACTIVE,
              event: 'FAILOVER_ACTIVATED',
              from: prevM,
              to: currentModel,
              category: repCls.category,
              reason: laneLastFailureNote,
            });
            persist({
              status: 'FALLBACK_ACTIVE',
              failover_state: FAILOVER_STATES.FALLBACK_ACTIVE,
              active_model: currentModel,
              used_fallback: true,
              retry_count: totalRetries,
              failover_count: totalFailovers,
              checkpoint_resets: totalCheckpointResets,
              lane_repair_attempts: laneRepairAttempts,
              lane_model_switches: laneModelSwitches,
              lane_attempt_seq: laneAttemptSeq,
              last_checkpoint_sha: lastCheckpointSha,
              session_id: currentSessionId,
              changed_files: recoveryAudit.changed_files,
              recovery_file: recoveryRel,
              last_category: repCls.category,
              last_reason: laneLastFailureNote,
            });
            continue;
          }

          // F-15(5) + F-16: prose-only guard on self-test repair delta (honoring smart-preserved timeout edits)!
          const postRepSnap = snapshotWorktreeFiles(worktreeDir, repAudit.changed_files);
          const repDelta = diffWorktreeSnapshots(preRepSnap, postRepSnap);
          const effectiveRepChanged = repDelta.length > 0 ? repDelta : repPreservedDeltaFiles;
          const repContract = validateCompletionContract({
            status: repRes.status,
            timedOut: repRes.timedOut,
            stalled: repRes.stalled,
            changedFiles: effectiveRepChanged,
            allowNoChange: Boolean(allowNoChange),
          });
          if (!repContract.complete) {
            laneGuardOk = false;
            laneGuardFailureStatus = 'INCOMPLETE_NO_CHANGES';
            laneLastFailureNote = `Self-test repair ${laneRepairAttempts}/${maxRepairPerBatch} exited 0 with prose only (zero file changes).`;
            persist({
              lane_guard_ok: false,
              lane_guard_failure_status: laneGuardFailureStatus,
              lane_last_failure_note: laneLastFailureNote,
              lane_repair_attempts: laneRepairAttempts,
              lane_model_switches: laneModelSwitches,
              last_category: 'INCOMPLETE_NO_CHANGES',
              last_reason: laneLastFailureNote,
            });
            repairAttemptDone = true;
            break;
          }

          // F-15(2): syntax and cross-lane import checks must pass before committing or reaching READY!
          const repGuard = runCodeQualityGuards({
            worktreeDir,
            ownership,
            agentId,
            changedFiles: repAudit.changed_files,
            batchLabel: `self-test-repair-${laneRepairAttempts}`,
            syntaxCheck,
            crossLaneCheck,
          });
          if (!repGuard.ok) {
            laneGuardOk = false;
            laneGuardFailureStatus = repGuard.status;
            laneLastFailureNote = repGuard.reason;
            persist({
              lane_guard_ok: false,
              lane_guard_failure_status: laneGuardFailureStatus,
              lane_last_failure_note: laneLastFailureNote,
              lane_repair_attempts: laneRepairAttempts,
              lane_model_switches: laneModelSwitches,
              last_category: repGuard.status,
              last_reason: repGuard.reason,
            });
            repairAttemptDone = true;
            break;
          }

          laneGuardOk = true;
          laneGuardFailureStatus = null;
          laneLastFailureNote = '';
          const repCkpt = commitBatchCheckpoint(worktreeDir, taskId, agentId, `self-test-repair-${laneRepairAttempts}`, repAudit.valid_changes);
          if (repCkpt.ok === false) {
            const ckptReason = `Failed to commit worktree self-test repair checkpoint (${laneRepairAttempts}): ${repCkpt.error || 'git commit failed'}`;
            persist({
              status: 'CHECKPOINT_ERROR',
              lane_repair_attempts: laneRepairAttempts,
              lane_model_switches: laneModelSwitches,
              last_error: ckptReason,
              last_category: 'CHECKPOINT_ERROR',
              last_reason: ckptReason,
              finished_at: new Date().toISOString(),
            });
            return { agent_id: agentId, status: 'CHECKPOINT_ERROR', exitCode: 1, error: ckptReason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
          }
          if (repCkpt.sha) lastCheckpointSha = repCkpt.sha;
          repPreservedDeltaFiles = [];
          persist({
            lane_guard_ok: true,
            lane_guard_failure_status: null,
            lane_last_failure_note: '',
            lane_repair_attempts: laneRepairAttempts,
            lane_model_switches: laneModelSwitches,
            last_checkpoint_sha: lastCheckpointSha,
          });
          repairAttemptDone = true;
          break;
        }

        if (!repairAttemptDone) {
          const limitReason = `${agentId} (self-test-repair-${laneRepairAttempts}) exceeded max operational fallback steps (${maxLaneOpSteps})`;
          persist({
            status: 'STOP_ESCALATION',
            failover_state: FAILOVER_STATES.STOP_ESCALATION,
            lane_repair_attempts: laneRepairAttempts,
            lane_model_switches: laneModelSwitches,
            last_error: limitReason,
            finished_at: new Date().toISOString(),
          });
          return { agent_id: agentId, status: 'STOP_ESCALATION', exitCode: 43, error: limitReason, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
        }
      }
    }

    // READY! Publish final read-only peer context.
    publishPeerContext(taskDir, agentId, worktreeDir, baseCommit, lastAudit, lastSummary);
    const finalFoState = usedFallback ? FAILOVER_STATES.RECOVERY_COMPLETE : FAILOVER_STATES.PRIMARY_ACTIVE;
    if (usedFallback) {
      appendModelSwitchLog(agentDir, {
        state: finalFoState,
        event: 'RECOVERY_COMPLETE',
        from: agentState.primary_model,
        to: currentModel,
        category: agentState.last_category || 'RECOVERED',
        reason: `${agentId} completed cleanly on ${currentModel} (${totalBatches}/${totalBatches} batches)`,
      });
    }
    persist({
      status: 'READY',
      failover_state: finalFoState,
      active_model: currentModel,
      used_fallback: usedFallback,
      retry_count: totalRetries,
      repair_count: totalRepairs,
      failover_count: totalFailovers,
      checkpoint_resets: totalCheckpointResets,
      last_checkpoint_sha: lastCheckpointSha,
      repair_exhausted: false,
      batch_plan: batchPlan,
      completed_batches: totalBatches,
      current_batch_index: totalBatches,
      total_batches: totalBatches,
      session_id: currentSessionId,
      changed_files: lastAudit.changed_files,
      frozen_violations: [],
      ownership_violations: [],
      self_test: lastSelfTestResult,
      last_operation: lastOp,
      last_error: null,
      finished_at: new Date().toISOString(),
      history: [
        ...agentState.history,
        {
          model: currentModel,
          used_fallback: usedFallback,
          status: 'READY',
          batches_completed: totalBatches,
          changed_files: lastAudit.changed_files,
          at: new Date().toISOString(),
        },
      ],
    });
    return { agent_id: agentId, status: 'READY', exitCode: 0, state: agentState, usage_cost_usd: totalCostUsd, has_usage_cost: hasUsageCost };
  } finally {
    releaseLock();
  }
}

export async function runSwarmIteration({
  repoCwd,
  taskDir,
  taskId,
  stateFile,
  state,
  opencodePath,
  targetAgents = ['agent-01', 'agent-02'],
  resumeMode = false,
  timeoutSec = 300,
  stallTimeoutSec = 0,
  retryDelayMs = 3000,
  integrationCmd = '',
  allowNoChange = false,
  linkDeps = true,
  laneSelfTests = {},
  batchMode = 'auto',
  batchesPerLane = null,
  maxFilesPerBatch = null,
  syntaxCheck = true,
  crossLaneCheck = true,
  maxRepairPerBatch = DEFAULT_MAX_REPAIR_PER_BATCH,
  maxModelSwitchPerBatch = DEFAULT_MAX_MODEL_SWITCH_PER_BATCH,
  coordLockHeld = false,
  forceOverride = false,
}) {
  // Preserve existing root `.duo-loop/<TASK-ID>/.lock` mechanism for orchestration-level mutual exclusion;
  // per-agent locks (`agent-01/.lock`, `agent-02/.lock`) enforce parallel lane isolation inside OpenCode execution.
  const coordLockPath = path.join(taskDir, '.lock');
  let releaseCoordLock = () => {};
  if (!coordLockHeld) {
    try {
      releaseCoordLock = await acquireScopedLock(coordLockPath, 'swarm', `${taskId}/swarm`);
    } catch (err) {
      return { ok: false, exitCode: 5, payload: { status: 'LOCKED', error: err.message, lock: err.lock } };
    }
  }

  try {
    const ownershipPath = path.join(taskDir, 'ownership.json');
    if (!fs.existsSync(ownershipPath)) {
      return { ok: false, exitCode: 1, payload: { status: 'MISSING_OWNERSHIP', error: `Missing ${ownershipPath}` } };
    }
    const rawOwnership = readJson(ownershipPath);
    const val = validateOwnershipManifest(rawOwnership, state.frozen_files || []);
    if (!val.ok) {
      return { ok: false, exitCode: 1, payload: { status: 'INVALID_OWNERSHIP', errors: val.errors } };
    }
    const liveDigest = computeOwnershipDigest(val.normalized);
    if (state.ownership_sha256 && state.ownership_sha256 !== liveDigest) {
      return {
        ok: false,
        exitCode: 3,
        payload: {
          status: 'OWNERSHIP_MUTATED',
          error: 'ownership.json digest changed since init (immutable ownership violation). Use L2 replan to update ownership explicitly.',
          expected_sha256: state.ownership_sha256,
          actual_sha256: liveDigest,
        },
      };
    }

    const baseCommit = state.foundation_commit;
    if (!baseCommit) {
      return { ok: false, exitCode: 1, payload: { status: 'MISSING_BASELINE', error: 'Swarm mode requires a committed Git baseline SHA.' } };
    }

    const nextIter = resumeMode && state.iteration > 0 ? state.iteration : (state.iteration || 0) + 1;
    state.iteration = nextIter;
    // F-05: clear any stale integration result at the start of every swarm iteration/resume.
    state.integration = null;
    if (!resumeMode) {
      state.swarm_runs = Number(state.swarm_runs || 0) + 1;
    } else {
      state.resume_runs = Number(state.resume_runs || 0) + 1;
    }
    state.status = 'SWARM_RUNNING';
    state.updated_at = new Date().toISOString();
    writeJsonAtomic(stateFile, state);

    // Pre-create isolated worktrees sequentially to avoid .git worktree lock contention,
    // then run both OpenCode CLI lanes truly in parallel via Promise.all!
    const preparedWorktrees = {};
    for (const agentId of targetAgents) {
      const existing = readJsonSafe(path.join(taskDir, agentId, 'state.json'));
      if (resumeMode && existing?.status === 'READY' && existing?.base_commit === baseCommit) {
        continue;
      }
      if (resumeMode && Number(existing?.iteration) === nextIter && existing?.repair_exhausted === true && !forceOverride) {
        const msg = `${agentId} repair budget already exhausted for iter-${pad2(nextIter)}; refusing --resume without --force-override.`;
        state.status = existing.status || 'SELF_TEST_FAILED';
        state.last_error = msg;
        state.updated_at = new Date().toISOString();
        writeJsonAtomic(stateFile, state);
        return {
          ok: false,
          exitCode: 1,
          payload: { task_id: taskId, iteration: nextIter, status: state.status, error: msg, repair_exhausted: true },
        };
      }
      const wtRes = ensureAgentWorktree(repoCwd, taskDir, taskId, agentId, baseCommit, { clean: false, linkDeps });
      if (!wtRes.ok) {
        state.status = 'EXEC_ERROR';
        state.last_error = wtRes.error;
        state.updated_at = new Date().toISOString();
        writeJsonAtomic(stateFile, state);
        return {
          ok: false,
          exitCode: 1,
          payload: { task_id: taskId, iteration: nextIter, status: 'EXEC_ERROR', error: wtRes.error },
        };
      }
      applyWorktreeWriteProtection(wtRes.worktreeDir, val.normalized[agentId].editable_files);
      preparedWorktrees[agentId] = wtRes;
    }

    const sharedBudget = {
      spentUsd: Number(state.budget?.spent_usd || 0),
      hasUsageCost: false,
    };

    // Run targeted lanes truly in parallel!
    const laneResults = await Promise.all(
      targetAgents.map((agentId) =>
        runAgentLane({
          agentId,
          repoCwd,
          taskDir,
          taskId,
          baseCommit,
          ownership: val.normalized,
          ownershipPath,
          frozenFiles: state.frozen_files || [],
          opencodePath,
          nextIter,
          timeoutSec,
          stallTimeoutSec,
          retryDelayMs,
          allowNoChange,
          resumeMode,
          linkDeps,
          laneSelfTests,
          batchMode,
          batchesPerLane,
          maxFilesPerBatch,
          syntaxCheck,
          crossLaneCheck,
          maxRepairPerBatch,
          maxModelSwitchPerBatch,
          preparedWorktree: preparedWorktrees[agentId] || null,
          budget: state.budget || null,
          sharedBudget,
          forceOverride,
        })
      )
    );

    // Load durable states for active lanes (supports explicit single-lane mode).
    const activeLanes = val.mode === 'single' ? ['agent-01'] : ['agent-01', 'agent-02'];
    const allAgentStates = {};
    for (const aid of activeLanes) {
      allAgentStates[aid] = readJsonSafe(path.join(taskDir, aid, 'state.json')) || null;
    }

    const totalUsageCost = Number(laneResults.reduce((sum, r) => sum + Number(r.usage_cost_usd || 0), 0).toFixed(6));
    const hasUsageCost = laneResults.some((r) => r.has_usage_cost) || sharedBudget.hasUsageCost;
    if (hasUsageCost) {
      state.budget = {
        ...(state.budget || {}),
        spent_usd: Number(sharedBudget.spentUsd.toFixed(6)),
        accounting_mode: 'cli_usage',
      };
    }

    const violationLane = laneResults.find((r) => r.status === 'SCOPE_VIOLATION' || r.status === 'OWNERSHIP_VIOLATION');
    const escalationLane = laneResults.find((r) => r.status === 'STOP_ESCALATION');
    const failedLane = laneResults.find((r) => r.exitCode !== 0);

    const agentsSummary = val.mode === 'single'
      ? { 'agent-01': allAgentStates['agent-01'] }
      : {
          'agent-01': allAgentStates['agent-01'],
          'agent-02': allAgentStates['agent-02'],
        };

    if (violationLane) {
      state.status = violationLane.status;
      state.last_error = violationLane.error || violationLane.status;
      state.history.push({
        iteration: nextIter,
        event: 'SWARM_RUN',
        status: violationLane.status,
        agents: targetAgents,
        error: violationLane.error,
        at: new Date().toISOString(),
      });
      state.updated_at = new Date().toISOString();
      writeJsonAtomic(stateFile, state);
      return {
        ok: false,
        exitCode: 3,
        payload: {
          task_id: taskId,
          iteration: nextIter,
          status: violationLane.status,
          error: violationLane.error,
          agents: agentsSummary,
        },
      };
    }

    if (escalationLane || failedLane) {
      const primaryFail = escalationLane || failedLane;
      const finalStatus = escalationLane ? 'STOP_ESCALATION' : primaryFail.status;
      const finalExit = escalationLane ? 43 : (primaryFail.exitCode || 1);
      state.status = finalStatus;
      state.last_error = primaryFail.error || finalStatus;
      state.history.push({
        iteration: nextIter,
        event: 'SWARM_RUN',
        status: finalStatus,
        agents: targetAgents,
        error: primaryFail.error,
        at: new Date().toISOString(),
      });
      state.updated_at = new Date().toISOString();
      writeJsonAtomic(stateFile, state);
      return {
        ok: false,
        exitCode: finalExit,
        payload: {
          task_id: taskId,
          iteration: nextIter,
          status: finalStatus,
          error: primaryFail.error,
          agents: agentsSummary,
        },
      };
    }

    // Both lanes READY -> acquire integration lock & run Integration Gate
    const intLockPath = path.join(taskDir, 'runner', 'integration.lock');
    let releaseIntLock;
    try {
      releaseIntLock = await acquireScopedLock(intLockPath, 'integration', `${taskId}/integration`);
    } catch (err) {
      return { ok: false, exitCode: 5, payload: { status: 'LOCKED', error: err.message, agents: agentsSummary } };
    }

    let gate;
    try {
      state.status = 'INTEGRATING';
      state.updated_at = new Date().toISOString();
      writeJsonAtomic(stateFile, state);

      gate = await runIntegrationGate({
        repoCwd,
        taskDir,
        taskId,
        baseCommit,
        ownership: val.normalized,
        frozenFiles: state.frozen_files || [],
        agentStates: allAgentStates,
        integrationCmd,
        timeoutSec,
        applyToWorkspace: true,
        linkDeps,
      });
    } finally {
      releaseIntLock();
    }

    // F-05: always stamp iteration on state.integration so stale passed results cannot satisfy later PASS checks.
    state.integration = { ...gate.result, iteration: nextIter };
    state.status = gate.ok ? 'EXECUTED' : gate.result.status;
    state.last_error = gate.ok ? null : (gate.result.error || gate.result.status);
    state.history.push({
      iteration: nextIter,
      event: 'SWARM_INTEGRATION',
      status: gate.result.status,
      passed: gate.result.passed,
      integrated_files: gate.result.integrated_files || [],
      conflicts: gate.result.conflicts || [],
      at: new Date().toISOString(),
    });
    state.updated_at = new Date().toISOString();
    writeJsonAtomic(stateFile, state);

    return {
      ok: gate.ok,
      exitCode: gate.exitCode,
      payload: {
        task_id: taskId,
        iteration: nextIter,
        status: state.status,
        agents: agentsSummary,
        integration: gate.result,
        usage_cost_usd: totalUsageCost,
        has_usage_cost: hasUsageCost,
      },
    };
  } finally {
    releaseCoordLock();
  }
}
