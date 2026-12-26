/**
 * utils.mjs — Shared zero-dependency helpers for OpenCode Duo runner scripts.
 * Centralizes atomic JSON IO, atomic cross-process locks, process checks, Git calls, and Windows cmd.exe quoting.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

let atomicTmpSeq = 0;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = typeof SharedArrayBuffer === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

function syncSleep(ms) {
  const delay = Math.max(1, Math.floor(Number(ms) || 1));
  if (SLEEP_BUF && typeof Atomics?.wait === 'function') {
    try {
      Atomics.wait(SLEEP_BUF, 0, 0, delay);
      return;
    } catch {
      // Fallback below when Atomics.wait is disallowed on the current thread.
    }
  }
  const end = Date.now() + delay;
  while (Date.now() < end) {
    // Synchronous backoff fallback
  }
}

function unlinkQuiet(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Already removed or inaccessible
  }
}

function writeTempFile(basePath, content) {
  atomicTmpSeq += 1;
  const rand = crypto.randomBytes(6).toString('hex');
  const tmp = `${basePath}.${process.pid}.${Date.now()}.${atomicTmpSeq}.${rand}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  return tmp;
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function sleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

export function readJsonSafe(filePath) {
  try {
    return readJson(filePath);
  } catch {
    return null;
  }
}

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = writeTempFile(filePath, JSON.stringify(data, null, 2) + '\n');
  const maxAttempts = 6;
  let lastErr = null;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt === maxAttempts) {
          throw err;
        }
        syncSleep(20 * attempt);
      }
    }
    throw lastErr;
  } catch (err) {
    unlinkQuiet(tmp);
    throw err;
  }
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function inspectLockFile(lockPath, staleGraceMs) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, stale: false, holder: null };
    return { exists: true, stale: false, holder: null };
  }
  const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
  let raw = '';
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch {
    return { exists: true, stale: ageMs >= staleGraceMs, holder: null };
  }
  if (!raw.trim()) {
    return { exists: true, stale: ageMs >= staleGraceMs, holder: null };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return { exists: true, stale: ageMs >= staleGraceMs, holder: null };
  }
  const pid = Number(parsed?.pid);
  if (!parsed || typeof parsed !== 'object' || !Number.isInteger(pid) || pid <= 0) {
    return { exists: true, stale: ageMs >= staleGraceMs, holder: parsed };
  }
  if (!isPidAlive(pid)) {
    return { exists: true, stale: true, holder: parsed };
  }
  return { exists: true, stale: false, holder: parsed };
}

function tryLinkPayload(targetPath, record) {
  const tmp = writeTempFile(targetPath, JSON.stringify(record, null, 2) + '\n');
  try {
    fs.linkSync(tmp, targetPath);
    return { ok: true, exists: false };
  } catch (err) {
    if (err?.code === 'EEXIST') return { ok: false, exists: true };
    return { ok: false, exists: false, error: err };
  } finally {
    unlinkQuiet(tmp);
  }
}

function releaseIfTokenMatches(filePath, token, pid = null) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const cur = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (cur?.token !== token) return false;
    if (pid !== null && Number(cur?.pid) !== Number(pid)) return false;
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function reclaimStaleLock(lockPath, staleGraceMs) {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimToken = crypto.randomBytes(8).toString('hex');
  const reclaimRecord = { pid: process.pid, token: reclaimToken, started_at: new Date().toISOString() };
  let claimed = tryLinkPayload(reclaimPath, reclaimRecord);
  if (!claimed.ok && claimed.exists) {
    const info = inspectLockFile(reclaimPath, Math.max(staleGraceMs, 2000));
    if (info.stale) {
      try {
        const raw = fs.readFileSync(reclaimPath, 'utf8');
        const parsed = raw.trim() ? JSON.parse(raw.replace(/^\uFEFF/, '')) : null;
        if (parsed?.token) releaseIfTokenMatches(reclaimPath, parsed.token);
        else unlinkQuiet(reclaimPath);
      } catch {
        unlinkQuiet(reclaimPath);
      }
      claimed = tryLinkPayload(reclaimPath, reclaimRecord);
    }
  }
  if (!claimed.ok) return false;
  try {
    // Re-check inside reclaim mutex so a waiter never unlinks a fresh live lock.
    const info = inspectLockFile(lockPath, staleGraceMs);
    if (info.exists && info.stale) {
      unlinkQuiet(lockPath);
      return true;
    }
    return false;
  } finally {
    releaseIfTokenMatches(reclaimPath, reclaimToken, process.pid);
  }
}

export function acquireAtomicLock(
  lockPath,
  payload = {},
  { staleGraceMs = 5000, maxWaitMs = 5000, pollMs = 40 } = {}
) {
  if (!lockPath || typeof lockPath !== 'string') {
    return { acquired: false, release: () => {}, holder: null, error: 'Missing lockPath' };
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(12).toString('hex');
  const basePayload = payload && typeof payload === 'object' ? payload : {};
  const record = {
    ...basePayload,
    pid: Number.isInteger(Number(basePayload.pid)) && Number(basePayload.pid) > 0
      ? Number(basePayload.pid)
      : process.pid,
    token,
    started_at: basePayload.started_at || new Date().toISOString(),
  };

  const waitLimit = Number.isFinite(maxWaitMs) && maxWaitMs >= 0 ? maxWaitMs : 5000;
  const grace = Number.isFinite(staleGraceMs) && staleGraceMs >= 0 ? staleGraceMs : 5000;
  const poll = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 40;
  const deadline = Date.now() + waitLimit;
  let lastHolder = null;

  while (true) {
    const attempt = tryLinkPayload(lockPath, record);
    if (attempt.ok) {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        releaseIfTokenMatches(lockPath, token, record.pid);
      };
      return { acquired: true, release, holder: record };
    }
    if (!attempt.exists) {
      return {
        acquired: false,
        release: () => {},
        holder: null,
        error: attempt.error?.message || String(attempt.error || 'lock link failed'),
      };
    }

    const info = inspectLockFile(lockPath, grace);
    if (info.holder !== null) lastHolder = info.holder;
    if (!info.exists) continue;
    if (info.stale) {
      if (reclaimStaleLock(lockPath, grace)) continue;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { acquired: false, release: () => {}, holder: lastHolder };
    }
    syncSleep(Math.min(poll, remaining));
  }
}

export function runGit(cwd, args, extra = {}) {
  const opts = {
    cwd,
    encoding: extra.encoding ?? 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: extra.maxBuffer ?? (25 * 1024 * 1024),
  };
  if (Number.isFinite(extra.timeout) && extra.timeout > 0) {
    opts.timeout = extra.timeout;
  }
  const res = spawnSync('git', args, opts);
  const shouldTrim = extra.trim !== false;
  let stdout = res.stdout;
  if (extra.encoding !== null) {
    const text = res.stdout || '';
    stdout = shouldTrim ? text.trim() : text;
  }
  return {
    ok: res.status === 0 && !res.error,
    status: res.status ?? -1,
    stdout,
    stderr: (res.stderr || res.error?.message || '').toString('utf8').trim(),
  };
}

export function quoteCmdArg(arg) {
  let s = String(arg ?? '');
  if (/[\0\r\n]/.test(s)) {
    throw new Error('Unsafe control character in Windows cmd argument');
  }
  s = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  s = `"${s}"`;
  // Escape cmd.exe metacharacters outside quotes; single-caret % blocks env expansion under cmd /c.
  s = s.replace(/([()!^"<>&|])/g, '^$1').replace(/%/g, '^%');
  return s;
}

/**
 * Builds the single command string for Windows `spawn(ComSpec, ['/d', '/s', '/c', line], { windowsVerbatimArguments: true })`.
 * Outer quotes neutralize cmd.exe `/s /c` stripping the first and last quote characters.
 */
export function buildCmdShimLine(binPath, args = []) {
  const bin = String(binPath ?? '');
  if (!bin || /[\0\r\n"]/.test(bin)) {
    throw new Error('Unsafe executable path for Windows cmd shim');
  }
  const escapedBin = bin.replace(/([()!^"<>&| ])/g, '^$1').replace(/%/g, '^%');
  const escapedArgs = args.map(quoteCmdArg);
  return `"${[escapedBin, ...escapedArgs].join(' ')}"`;
}
