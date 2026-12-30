/**
 * integration_gate.mjs — Deterministic patch validation, conflict detection, integration branch assembly,
 * and integration test runner for Restricted Parallel Swarm. Zero runtime dependencies.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { redactSecrets } from './failover_controller.mjs';
import { assertSafeChildPath, auditWorktreeChanges, detectCrossLaneImports, normalizeRelPath, restoreWorktreePermissions } from './ownership_guard.mjs';
import { readJsonSafe, runGit, writeJsonAtomic } from './utils.mjs';
import { ensureAgentWorktree } from './worktree_manager.mjs';

const IS_WIN = process.platform === 'win32';
const CASE_FOLD_FS = process.platform === 'win32' || process.platform === 'darwin';
const MAX_CMD_OUTPUT_BYTES = 1024 * 1024;
const SYMLINK_MODE_RE = /^(?:old|new|deleted file|new file) mode 120000\b|^index [0-9a-f]+\.\.[0-9a-f]+ 120000\b/im;

function toFsKey(relPath) {
  const norm = normalizeRelPath(relPath);
  return CASE_FOLD_FS ? norm.toLowerCase() : norm;
}

function lstatSafe(absPath) {
  try {
    return fs.lstatSync(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function appendBoundedUtf8(state, chunk) {
  const text = state.decoder.write(chunk);
  if (!text) return;
  state.buf += text;
  if (state.buf.length > MAX_CMD_OUTPUT_BYTES) {
    const keepHead = Math.floor(MAX_CMD_OUTPUT_BYTES * 0.25);
    const keepTail = MAX_CMD_OUTPUT_BYTES - keepHead - 64;
    state.buf = `${state.buf.slice(0, keepHead)}\n...[output truncated]...\n${state.buf.slice(-keepTail)}`;
    state.truncated = true;
  }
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

function runShellCommand(cmdStr, cwd, timeoutSec = 300, repoCwd = null) {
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
    const outState = { decoder: new StringDecoder('utf8'), buf: '', truncated: false };
    const errState = { decoder: new StringDecoder('utf8'), buf: '', truncated: false };
    let timedOut = false;
    const timer = timeoutSec > 0
      ? setTimeout(() => {
          timedOut = true;
          if (IS_WIN && child.pid) {
            spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          } else if (child.pid) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch {
              try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }
          }
        }, timeoutSec * 1000)
      : null;
    const flushDecoders = () => {
      const remOut = outState.decoder.end();
      const remErr = errState.decoder.end();
      if (remOut) outState.buf += remOut;
      if (remErr) errState.buf += remErr;
    };
    child.stdout.on('data', (c) => appendBoundedUtf8(outState, c));
    child.stderr.on('data', (c) => appendBoundedUtf8(errState, c));
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      flushDecoders();
      resolve({ status: -1, stdout: outState.buf, stderr: `${errState.buf}\n${err.message}`.trim(), timedOut });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      flushDecoders();
      resolve({ status: code ?? -1, stdout: outState.buf, stderr: errState.buf, timedOut });
    });
  });
}

function saveResult(taskDir, result) {
  const outPath = path.join(taskDir, 'integration', 'result.json');
  writeJsonAtomic(outPath, result);
  return outPath;
}

function saveLastAppliedReceipt(taskDir, result) {
  const outPath = path.join(taskDir, 'integration', 'last-applied.json');
  writeJsonAtomic(outPath, {
    passed: true,
    applied_to_workspace: true,
    base_commit: result.base_commit,
    applied_checksums: result.applied_checksums || {},
    applied_untracked: result.applied_untracked || [],
    applied_deletions: result.applied_deletions || [],
    updated_at: result.updated_at || new Date().toISOString(),
  });
  return outPath;
}

function sha256File(absPath) {
  try {
    const stat = lstatSafe(absPath);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    return null;
  }
}

function getBaseTrackedLookup(repoCwd, baseCommit) {
  const res = runGit(repoCwd, ['ls-tree', '-r', '--name-only', '-z', baseCommit], { encoding: null });
  if (!res.ok || !res.stdout) {
    return { ok: false, map: new Map(), error: res.stderr || 'git ls-tree failed' };
  }
  const map = new Map();
  for (const raw of res.stdout.toString('utf8').split('\0')) {
    const norm = normalizeRelPath(raw);
    if (!norm) continue;
    map.set(toFsKey(norm), norm);
  }
  return { ok: true, map, error: null };
}

function parseGitDiffRaw(rawBuf) {
  const entries = [];
  if (!rawBuf || rawBuf.length === 0) return entries;
  const tokens = rawBuf.toString('utf8').split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i];
    const relPath = tokens[i + 1];
    if (!meta || !relPath) continue;
    const parts = meta.replace(/^:/, '').trim().split(/\s+/);
    if (parts.length < 5) continue;
    entries.push({
      oldMode: parts[0],
      newMode: parts[1],
      status: parts[4],
      path: normalizeRelPath(relPath),
    });
  }
  return entries;
}

function unquotePatchPath(raw) {
  const stripped = String(raw || '').split('\t')[0].trim();
  if (stripped.startsWith('"') && stripped.endsWith('"') && stripped.length >= 2) {
    return stripped.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return stripped;
}

function validatePatchSafety(targetRoot, patchBuffer, rawEntries = []) {
  for (const entry of rawEntries) {
    if (entry.oldMode === '120000' || entry.newMode === '120000') {
      return { ok: false, file: entry.path, reason: `Symlink/typechange mode 120000 rejected for ${entry.path}` };
    }
    const safe = assertSafeChildPath(targetRoot, entry.path, { rejectSymlink: true });
    if (!safe.ok) {
      return { ok: false, file: entry.path, reason: safe.error };
    }
  }
  const text = patchBuffer ? patchBuffer.toString('utf8') : '';
  let inHunk = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (inHunk) continue;
    if (SYMLINK_MODE_RE.test(line)) {
      return { ok: false, file: rawEntries[0]?.path || 'patch', reason: 'Symlink/typechange mode 120000 rejected in patch header' };
    }
    let candidate = null;
    if (line.startsWith('--- ')) {
      const p = unquotePatchPath(line.slice(4));
      if (p !== '/dev/null') candidate = p.replace(/^a\//, '');
    } else if (line.startsWith('+++ ')) {
      const p = unquotePatchPath(line.slice(4));
      if (p !== '/dev/null') candidate = p.replace(/^b\//, '');
    } else if (line.startsWith('rename from ')) {
      candidate = unquotePatchPath(line.slice(12));
    } else if (line.startsWith('rename to ')) {
      candidate = unquotePatchPath(line.slice(10));
    } else if (line.startsWith('copy from ')) {
      candidate = unquotePatchPath(line.slice(10));
    } else if (line.startsWith('copy to ')) {
      candidate = unquotePatchPath(line.slice(8));
    }
    if (candidate) {
      const safe = assertSafeChildPath(targetRoot, candidate, { rejectSymlink: true });
      if (!safe.ok) {
        return { ok: false, file: candidate, reason: safe.error };
      }
    }
  }
  return { ok: true, file: null, reason: null };
}

function planPriorIntegrationCleanup(repoCwd, taskDir, baseCommit, baseLookup) {
  const latest = readJsonSafe(path.join(taskDir, 'integration', 'result.json'));
  const prev = (latest && latest.passed === true && latest.applied_to_workspace === true)
    ? latest
    : readJsonSafe(path.join(taskDir, 'integration', 'last-applied.json'));
  if (!prev || prev.passed !== true || prev.applied_to_workspace !== true || prev.base_commit !== baseCommit) {
    return { ok: false, reason: 'no_matching_prior_integration', trackedToRestore: [], untrackedToDelete: [], allFiles: [], allFileKeys: new Set() };
  }
  const checksums = prev.applied_checksums && typeof prev.applied_checksums === 'object' ? prev.applied_checksums : {};
  const checksumEntries = Object.entries(checksums);
  const deletionList = Array.isArray(prev.applied_deletions) ? prev.applied_deletions.map(normalizeRelPath).filter(Boolean) : [];
  if (checksumEntries.length === 0 && deletionList.length === 0) {
    return { ok: false, reason: 'no_prior_checksums', trackedToRestore: [], untrackedToDelete: [], allFiles: [], allFileKeys: new Set() };
  }
  if (!baseLookup.ok) {
    return { ok: false, reason: `base_tree_lookup_failed: ${baseLookup.error}`, trackedToRestore: [], untrackedToDelete: [], allFiles: [], allFileKeys: new Set() };
  }

  for (const [rel, expectedHash] of checksumEntries) {
    const safe = assertSafeChildPath(repoCwd, rel, { rejectSymlink: true });
    if (!safe.ok) {
      return { ok: false, reason: `unsafe_prior_path: ${safe.error}`, file: rel, trackedToRestore: [], untrackedToDelete: [], allFiles: [], allFileKeys: new Set() };
    }
    const curHash = sha256File(safe.absPath);
    if (!curHash || curHash !== expectedHash) {
      return { ok: false, reason: 'workspace_modified_since_last_integration', file: rel, trackedToRestore: [], untrackedToDelete: [], allFiles: [], allFileKeys: new Set() };
    }
  }

  const untrackedKeys = new Set((Array.isArray(prev.applied_untracked) ? prev.applied_untracked : []).map(toFsKey));
  const trackedSet = new Set();
  const untrackedToDelete = [];
  const allFilesSet = new Set();
  const allFileKeys = new Set();

  for (const rel of deletionList) {
    const safe = assertSafeChildPath(repoCwd, rel, { rejectSymlink: true });
    if (!safe.ok) {
      return { ok: false, reason: `unsafe_prior_path: ${safe.error}`, file: rel, trackedToRestore: [], untrackedToDelete: [], allFiles: [], allFileKeys: new Set() };
    }
    let existing = null;
    try {
      existing = lstatSafe(safe.absPath);
    } catch (err) {
      return { ok: false, reason: `stat_failed: ${err.message}`, file: rel, trackedToRestore: [], untrackedToDelete: [], allFiles: [], allFileKeys: new Set() };
    }
    if (existing) {
      return { ok: false, reason: 'workspace_modified_since_last_integration', file: rel, trackedToRestore: [], untrackedToDelete: [], allFiles: [], allFileKeys: new Set() };
    }
    const canonicalBase = baseLookup.map.get(toFsKey(safe.relPath)) || safe.relPath;
    trackedSet.add(canonicalBase);
    allFilesSet.add(canonicalBase);
    allFileKeys.add(toFsKey(canonicalBase));
  }

  for (const [relRaw] of checksumEntries) {
    const rel = normalizeRelPath(relRaw);
    const safe = assertSafeChildPath(repoCwd, rel, { rejectSymlink: true });
    if (!safe.ok) continue;
    const key = toFsKey(safe.relPath);
    const canonicalBase = baseLookup.map.get(key);
    allFilesSet.add(safe.relPath);
    allFileKeys.add(key);
    if (untrackedKeys.has(key) || !canonicalBase) {
      untrackedToDelete.push(safe.relPath);
    } else {
      trackedSet.add(canonicalBase);
    }
  }

  return {
    ok: true,
    reason: 'ready',
    trackedToRestore: Array.from(trackedSet),
    untrackedToDelete,
    allFiles: Array.from(allFilesSet),
    allFileKeys,
  };
}

function ensureParentDirsTracked(dirPath, rootDir, createdDirs) {
  const rootResolved = path.resolve(rootDir);
  const toCreate = [];
  let cur = path.resolve(dirPath);
  while (cur && cur !== rootResolved) {
    if (fs.existsSync(cur)) break;
    toCreate.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  fs.mkdirSync(dirPath, { recursive: true });
  for (const d of toCreate) createdDirs.add(d);
}

function captureRollbackEntry(absPath) {
  const lst = lstatSafe(absPath);
  if (!lst) return { kind: 'missing' };
  if (lst.isSymbolicLink()) return { kind: 'symlink', target: fs.readlinkSync(absPath), mode: lst.mode };
  if (lst.isFile()) return { kind: 'file', buf: fs.readFileSync(absPath), mode: lst.mode };
  if (lst.isDirectory()) return { kind: 'dir', mode: lst.mode };
  return { kind: 'other', mode: lst.mode };
}

function compareFilesSafe(srcAbs, dstAbs) {
  const srcStat = lstatSafe(srcAbs);
  const dstStat = lstatSafe(dstAbs);
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) {
    return { comparable: false, equal: false, reason: 'Source path is not a regular file' };
  }
  if (!dstStat) {
    return { comparable: true, exists: false, equal: false };
  }
  if (dstStat.isSymbolicLink()) {
    return { comparable: false, exists: true, equal: false, reason: 'Destination path is a symlink' };
  }
  if (!dstStat.isFile()) {
    return { comparable: false, exists: true, equal: false, reason: 'Destination path exists and is not a regular file (e.g. directory)' };
  }
  return { comparable: true, exists: true, equal: fs.readFileSync(srcAbs).equals(fs.readFileSync(dstAbs)) };
}

export async function runIntegrationGate({
  repoCwd,
  taskDir,
  taskId,
  baseCommit,
  ownership,
  frozenFiles = [],
  agentStates = {},
  integrationCmd = '',
  timeoutSec = 300,
  applyToWorkspace = true,
  linkDeps = true,
}) {
  const now = new Date().toISOString();
  const integrationDir = path.join(taskDir, 'integration');
  fs.mkdirSync(integrationDir, { recursive: true });

  const activeLanes = ownership?.mode === 'single' ? ['agent-01'] : ['agent-01', 'agent-02'];
  // 1. Completion gate: active agents must be READY on the exact same baseline SHA.
  const notReady = [];
  for (const agentId of activeLanes) {
    const st = agentStates[agentId];
    if (!st || st.status !== 'READY') {
      notReady.push({ agent_id: agentId, status: st?.status || 'MISSING' });
    } else if (!st.base_commit || st.base_commit !== baseCommit) {
      notReady.push({ agent_id: agentId, status: 'BASELINE_MISMATCH', expected: baseCommit, actual: st.base_commit || null });
    }
  }
  if (notReady.length > 0) {
    const result = {
      status: 'NOT_READY',
      passed: false,
      base_commit: baseCommit,
      not_ready: notReady,
      conflicts: [],
      frozen_violations: [],
      ownership_violations: [],
      updated_at: now,
    };
    saveResult(taskDir, result);
    return { ok: false, exitCode: 1, result };
  }

  // 2. Final ownership + frozen audit on active worktrees.
  const audits = {};
  const frozenViolations = [];
  const ownershipViolations = [];
  for (const agentId of activeLanes) {
    const st = agentStates[agentId];
    const allow = ownership?.[agentId]?.editable_files || [];
    const audit = auditWorktreeChanges(st.worktree_dir, baseCommit, allow, frozenFiles);
    if (audit.ok === false || audit.audit_error || audit.error) {
      const errMsg = audit.audit_error || audit.error || 'Unknown audit failure';
      const result = {
        status: 'INTEGRATION_ERROR',
        passed: false,
        base_commit: baseCommit,
        error: `Worktree audit failed for ${agentId}: ${redactSecrets(errMsg)}`,
        conflicts: [],
        frozen_violations: [],
        ownership_violations: [],
        updated_at: now,
      };
      saveResult(taskDir, result);
      return { ok: false, exitCode: 1, result };
    }
    audits[agentId] = audit;
    for (const f of audit.frozen_violations) frozenViolations.push({ agent_id: agentId, file: f });
    for (const f of audit.ownership_violations) ownershipViolations.push({ agent_id: agentId, file: f });
  }

  if (frozenViolations.length > 0 || ownershipViolations.length > 0) {
    const status = frozenViolations.length > 0 ? 'SCOPE_VIOLATION' : 'OWNERSHIP_VIOLATION';
    const result = {
      status,
      passed: false,
      base_commit: baseCommit,
      frozen_violations: frozenViolations,
      ownership_violations: ownershipViolations,
      conflicts: [],
      updated_at: now,
    };
    saveResult(taskDir, result);
    return { ok: false, exitCode: 3, result };
  }

  // 3. Disjointness / conflict detection across agent changed files.
  const conflicts = [];
  if (activeLanes.length > 1) {
    const files1 = new Set(audits['agent-01'].valid_changes.map((f) => normalizeRelPath(f).toLowerCase()));
    for (const f of audits['agent-02'].valid_changes) {
      if (files1.has(normalizeRelPath(f).toLowerCase())) {
        conflicts.push({ file: f, reason: 'Modified by both agent-01 and agent-02' });
      }
    }
  }
  if (conflicts.length > 0) {
    const result = {
      status: 'INTEGRATION_CONFLICT',
      passed: false,
      next_action: 'ESCALATE_TO_DECISION_3B',
      trigger_model_fallback: false,
      allowed_decisions: ['REWORK', 'L2', 'REJECT'],
      base_commit: baseCommit,
      conflicts,
      frozen_violations: [],
      ownership_violations: [],
      updated_at: now,
    };
    saveResult(taskDir, result);
    return { ok: false, exitCode: 6, result };
  }

  // 4. Create clean integration worktree anchored at baseCommit.
  const wtRes = ensureAgentWorktree(repoCwd, taskDir, taskId, 'integration', baseCommit, { clean: true, linkDeps });
  if (!wtRes.ok) {
    const result = {
      status: 'INTEGRATION_ERROR',
      passed: false,
      error: wtRes.error,
      conflicts: [],
      frozen_violations: [],
      ownership_violations: [],
      updated_at: now,
    };
    saveResult(taskDir, result);
    return { ok: false, exitCode: 1, result };
  }
  const intDir = wtRes.worktreeDir;
  restoreWorktreePermissions(intDir);

  // 5. Clear stale patches from prior runs and apply only current-run validated changes.
  for (const staleId of ['agent-01', 'agent-02']) {
    try { fs.unlinkSync(path.join(integrationDir, `${staleId}.patch`)); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  }
  const currentRunPatches = new Map();
  const appliedFiles = [];
  for (const agentId of activeLanes) {
    const st = agentStates[agentId];
    const audit = audits[agentId];
    const untrackedSet = new Set(audit.untracked_files);
    const trackedOwned = audit.valid_changes.filter((f) => !untrackedSet.has(f));
    const untrackedOwned = audit.untracked_files.filter((f) => audit.valid_changes.includes(f));

    if (trackedOwned.length > 0) {
      const rawRes = runGit(
        st.worktree_dir,
        ['diff', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', baseCommit, '--', ...trackedOwned],
        { encoding: null }
      );
      if (!rawRes.ok) {
        const result = {
          status: 'INTEGRATION_ERROR',
          passed: false,
          error: `Failed to inspect patch metadata from ${agentId}: ${rawRes.stderr}`,
          conflicts: [],
          frozen_violations: [],
          ownership_violations: [],
          updated_at: now,
        };
        saveResult(taskDir, result);
        return { ok: false, exitCode: 1, result };
      }
      const rawEntries = parseGitDiffRaw(rawRes.stdout);

      const diffBuf = runGit(
        st.worktree_dir,
        ['diff', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', baseCommit, '--', ...trackedOwned],
        { encoding: null }
      );
      if (!diffBuf.ok) {
        const result = {
          status: 'INTEGRATION_ERROR',
          passed: false,
          error: `Failed to capture patch from ${agentId}: ${diffBuf.stderr}`,
          conflicts: [],
          frozen_violations: [],
          ownership_violations: [],
          updated_at: now,
        };
        saveResult(taskDir, result);
        return { ok: false, exitCode: 1, result };
      }
      if (diffBuf.stdout && diffBuf.stdout.length > 0) {
        const patchCheck = validatePatchSafety(intDir, diffBuf.stdout, rawEntries);
        if (!patchCheck.ok) {
          const result = {
            status: 'OWNERSHIP_VIOLATION',
            passed: false,
            base_commit: baseCommit,
            conflicts: [{ agent_id: agentId, file: patchCheck.file, reason: patchCheck.reason }],
            frozen_violations: [],
            ownership_violations: [{ agent_id: agentId, file: patchCheck.file, reason: patchCheck.reason }],
            updated_at: now,
          };
          saveResult(taskDir, result);
          return { ok: false, exitCode: 3, result };
        }
        const patchFile = path.join(integrationDir, `${agentId}.patch`);
        fs.writeFileSync(patchFile, diffBuf.stdout);
        const check = runGit(intDir, ['apply', '--check', patchFile]);
        if (!check.ok) {
          const result = {
            status: 'INTEGRATION_CONFLICT',
            passed: false,
            base_commit: baseCommit,
            conflicts: [{ agent_id: agentId, file: trackedOwned.join(', '), reason: check.stderr || 'git apply --check failed' }],
            frozen_violations: [],
            ownership_violations: [],
            updated_at: now,
          };
          saveResult(taskDir, result);
          return { ok: false, exitCode: 6, result };
        }
        const apply = runGit(intDir, ['apply', patchFile]);
        if (!apply.ok) {
          const result = {
            status: 'INTEGRATION_CONFLICT',
            passed: false,
            base_commit: baseCommit,
            conflicts: [{ agent_id: agentId, file: trackedOwned.join(', '), reason: apply.stderr || 'git apply failed' }],
            frozen_violations: [],
            ownership_violations: [],
            updated_at: now,
          };
          saveResult(taskDir, result);
          return { ok: false, exitCode: 6, result };
        }
        currentRunPatches.set(agentId, { patchFile, patchBuffer: diffBuf.stdout, rawEntries });
        appliedFiles.push(...trackedOwned);
      }
    }

    for (const rel of untrackedOwned) {
      const safeSrc = assertSafeChildPath(st.worktree_dir, rel, { rejectSymlink: true });
      const safeDst = assertSafeChildPath(intDir, rel, { rejectSymlink: true });
      if (!safeSrc.ok || !safeDst.ok) {
        const result = {
          status: 'OWNERSHIP_VIOLATION',
          passed: false,
          base_commit: baseCommit,
          conflicts: [{ agent_id: agentId, file: rel, reason: safeSrc.error || safeDst.error }],
          frozen_violations: [],
          ownership_violations: [{ agent_id: agentId, file: rel }],
          updated_at: now,
        };
        saveResult(taskDir, result);
        return { ok: false, exitCode: 3, result };
      }
      if (lstatSafe(safeDst.absPath)) {
        const result = {
          status: 'INTEGRATION_CONFLICT',
          passed: false,
          base_commit: baseCommit,
          conflicts: [{ agent_id: agentId, file: rel, reason: 'Target file already exists in integration branch (refusing silent overwrite)' }],
          frozen_violations: [],
          ownership_violations: [],
          updated_at: now,
        };
        saveResult(taskDir, result);
        return { ok: false, exitCode: 6, result };
      }
      fs.mkdirSync(path.dirname(safeDst.absPath), { recursive: true });
      fs.copyFileSync(safeSrc.absPath, safeDst.absPath);
      appliedFiles.push(safeDst.relPath);
    }
  }

  // 6. Re-audit combined integration worktree against frozen + combined ownership.
  const combinedAllow = [
    ...(ownership?.['agent-01']?.editable_files || []),
    ...(ownership?.['agent-02']?.editable_files || []),
  ];
  const combinedAudit = auditWorktreeChanges(intDir, baseCommit, combinedAllow, frozenFiles);
  if (combinedAudit.ok === false || combinedAudit.audit_error || combinedAudit.error) {
    const errMsg = combinedAudit.audit_error || combinedAudit.error || 'Unknown audit failure';
    const result = {
      status: 'INTEGRATION_ERROR',
      passed: false,
      base_commit: baseCommit,
      error: `Combined integration worktree audit failed: ${redactSecrets(errMsg)}`,
      conflicts: [],
      frozen_violations: [],
      ownership_violations: [],
      updated_at: now,
    };
    saveResult(taskDir, result);
    return { ok: false, exitCode: 1, result };
  }
  if (combinedAudit.frozen_violations.length > 0 || combinedAudit.ownership_violations.length > 0) {
    const status = combinedAudit.frozen_violations.length > 0 ? 'SCOPE_VIOLATION' : 'OWNERSHIP_VIOLATION';
    const result = {
      status,
      passed: false,
      base_commit: baseCommit,
      frozen_violations: combinedAudit.frozen_violations.map((f) => ({ agent_id: 'integration', file: f })),
      ownership_violations: combinedAudit.ownership_violations.map((f) => ({ agent_id: 'integration', file: f })),
      conflicts: [],
      updated_at: now,
    };
    saveResult(taskDir, result);
    return { ok: false, exitCode: 3, result };
  }

  // 6b. Shift-Left Integration Backstop: verify zero direct cross-lane imports across assembled code.
  const crossHits = detectCrossLaneImports(intDir, ownership);
  if (crossHits.length > 0) {
    const result = {
      status: 'CROSS_LANE_IMPORT',
      passed: false,
      next_action: 'ESCALATE_TO_DECISION_3B',
      trigger_model_fallback: false,
      allowed_decisions: ['REWORK', 'L2', 'REJECT'],
      base_commit: baseCommit,
      cross_lane_imports: crossHits,
      conflicts: [],
      frozen_violations: [],
      ownership_violations: [],
      updated_at: now,
    };
    saveResult(taskDir, result);
    return { ok: false, exitCode: 1, result };
  }

  // 7. Run integration test/build command inside integration worktree (if supplied).
  let testResult = { ran: false, cmd: null, exit_code: 0, timed_out: false, passed: true, log_file: null };
  const logFile = path.join(integrationDir, 'integration.log');
  if (integrationCmd && integrationCmd.trim()) {
    const runRes = await runShellCommand(integrationCmd.trim(), intDir, timeoutSec, repoCwd);
    const combinedOut = runRes.stderr
      ? `${runRes.stdout}${runRes.stdout && !runRes.stdout.endsWith('\n') ? '\n' : ''}\n--- STDERR ---\n${runRes.stderr}\n`
      : runRes.stdout;
    fs.writeFileSync(logFile, redactSecrets(combinedOut || `(no output, exit_code=${runRes.status})\n`), 'utf8');
    testResult = {
      ran: true,
      cmd: integrationCmd.trim(),
      exit_code: runRes.status,
      timed_out: runRes.timedOut,
      passed: !runRes.timedOut && runRes.status === 0,
      log_file: logFile,
    };
    if (!testResult.passed) {
      const result = {
        status: 'INTEGRATION_TEST_FAILED',
        passed: false,
        next_action: 'ESCALATE_TO_DECISION_3B',
        trigger_model_fallback: false,
        allowed_decisions: ['REWORK', 'L2', 'REJECT'],
        base_commit: baseCommit,
        integration_branch: wtRes.branchName,
        integration_worktree: intDir,
        integrated_files: Array.from(new Set(appliedFiles)).sort(),
        conflicts: [],
        frozen_violations: [],
        ownership_violations: [],
        integration_test: testResult,
        updated_at: now,
      };
      saveResult(taskDir, result);
      return { ok: false, exitCode: runRes.timedOut ? 124 : 1, result };
    }
  }

  // 8. Apply verified integrated patch onto main workspace (all-or-nothing with rollback; NO silent overwrite!)
  let autoClean = { cleaned: false, reason: 'not_run' };
  const appliedChecksums = {};
  const appliedUntracked = [];
  const appliedDeletions = [];
  if (applyToWorkspace) {
    const wsCheckFiles = Array.from(new Set(appliedFiles)).sort();
    const baseLookup = getBaseTrackedLookup(repoCwd, baseCommit);
    const cleanPlan = planPriorIntegrationCleanup(repoCwd, taskDir, baseCommit, baseLookup);
    const preExistingUntrackedKeys = new Set();

    // Pre-validate patch safety (symlink mode 120000 & safe child paths) before touching workspace.
    for (const agentId of activeLanes) {
      const patchInfo = currentRunPatches.get(agentId);
      if (patchInfo) {
        const wsPatchCheck = validatePatchSafety(repoCwd, patchInfo.patchBuffer, patchInfo.rawEntries);
        if (!wsPatchCheck.ok) {
          const result = {
            status: 'OWNERSHIP_VIOLATION',
            passed: false,
            auto_clean_status: { cleaned: false, reason: cleanPlan.reason },
            conflicts: [{ agent_id: agentId, file: wsPatchCheck.file, reason: wsPatchCheck.reason }],
            frozen_violations: [],
            ownership_violations: [{ agent_id: agentId, file: wsPatchCheck.file, reason: wsPatchCheck.reason }],
            updated_at: now,
          };
          saveResult(taskDir, result);
          return { ok: false, exitCode: 3, result };
        }
        const overlapsPrior = patchInfo.rawEntries.some((e) => cleanPlan.allFileKeys.has(toFsKey(e.path)));
        if (!overlapsPrior) {
          const preCheck = runGit(repoCwd, ['apply', '--check', patchInfo.patchFile]);
          if (!preCheck.ok) {
            const result = {
              status: 'INTEGRATION_CONFLICT',
              passed: false,
              next_action: 'ESCALATE_TO_DECISION_3B',
              trigger_model_fallback: false,
              allowed_decisions: ['REWORK', 'L2', 'REJECT'],
              auto_clean_status: { cleaned: false, reason: cleanPlan.reason },
              base_commit: baseCommit,
              integration_branch: wtRes.branchName,
              integration_worktree: intDir,
              integrated_files: wsCheckFiles,
              conflicts: [{ agent_id: agentId, file: 'workspace', reason: `Cannot apply ${agentId} patch to main workspace (pre-clean check failed): ${preCheck.stderr}` }],
              frozen_violations: [],
              ownership_violations: [],
              integration_test: testResult,
              updated_at: now,
            };
            saveResult(taskDir, result);
            return { ok: false, exitCode: 6, result };
          }
        }
      }

      const untrackedOwned = audits[agentId].untracked_files.filter((f) => audits[agentId].valid_changes.includes(f));
      for (const rel of untrackedOwned) {
        const safeWs = assertSafeChildPath(repoCwd, rel, { rejectSymlink: true });
        if (!safeWs.ok) {
          const result = {
            status: 'OWNERSHIP_VIOLATION',
            passed: false,
            auto_clean_status: { cleaned: false, reason: cleanPlan.reason },
            conflicts: [{ agent_id: agentId, file: rel, reason: safeWs.error }],
            frozen_violations: [],
            ownership_violations: [{ agent_id: agentId, file: rel }],
            updated_at: now,
          };
          saveResult(taskDir, result);
          return { ok: false, exitCode: 3, result };
        }
        const key = toFsKey(safeWs.relPath);
        if (!cleanPlan.allFileKeys.has(key)) {
          const cmp = compareFilesSafe(path.join(intDir, safeWs.relPath), safeWs.absPath);
          if (!cmp.comparable) {
            const result = {
              status: 'INTEGRATION_CONFLICT',
              passed: false,
              next_action: 'ESCALATE_TO_DECISION_3B',
              trigger_model_fallback: false,
              allowed_decisions: ['REWORK', 'L2', 'REJECT'],
              auto_clean_status: { cleaned: false, reason: cleanPlan.reason },
              base_commit: baseCommit,
              integration_branch: wtRes.branchName,
              integration_worktree: intDir,
              integrated_files: wsCheckFiles,
              conflicts: [{ agent_id: agentId, file: rel, reason: cmp.reason }],
              frozen_violations: [],
              ownership_violations: [],
              integration_test: testResult,
              updated_at: now,
            };
            saveResult(taskDir, result);
            return { ok: false, exitCode: 6, result };
          }
          if (cmp.exists) {
            if (!cmp.equal) {
              const result = {
                status: 'INTEGRATION_CONFLICT',
                passed: false,
                next_action: 'ESCALATE_TO_DECISION_3B',
                trigger_model_fallback: false,
                allowed_decisions: ['REWORK', 'L2', 'REJECT'],
                auto_clean_status: { cleaned: false, reason: cleanPlan.reason },
                base_commit: baseCommit,
                integration_branch: wtRes.branchName,
                integration_worktree: intDir,
                integrated_files: wsCheckFiles,
                conflicts: [{ agent_id: agentId, file: rel, reason: 'File already exists with different content in main workspace' }],
                frozen_violations: [],
                ownership_violations: [],
                integration_test: testResult,
                updated_at: now,
              };
              saveResult(taskDir, result);
              return { ok: false, exitCode: 6, result };
            }
            preExistingUntrackedKeys.add(key);
          }
        }
      }
    }

    // Snapshot pre-apply state (including prior integration files) for full atomic rollback.
    const rollbackSnap = new Map();
    const createdDirs = new Set();
    const snapTargets = new Set([...wsCheckFiles, ...(cleanPlan.ok ? cleanPlan.allFiles : [])]);
    try {
      for (const rel of snapTargets) {
        const safe = assertSafeChildPath(repoCwd, rel, { rejectSymlink: true });
        if (!safe.ok) {
          const result = {
            status: 'OWNERSHIP_VIOLATION',
            passed: false,
            conflicts: [{ file: rel, reason: safe.error }],
            frozen_violations: [],
            ownership_violations: [{ agent_id: 'workspace', file: rel }],
            updated_at: now,
          };
          saveResult(taskDir, result);
          return { ok: false, exitCode: 3, result };
        }
        rollbackSnap.set(safe.absPath, captureRollbackEntry(safe.absPath));
      }
    } catch (err) {
      const result = {
        status: 'INTEGRATION_ERROR',
        passed: false,
        error: `Failed to snapshot workspace before apply: ${redactSecrets(err?.message || String(err))}`,
        conflicts: [],
        frozen_violations: [],
        ownership_violations: [],
        updated_at: now,
      };
      saveResult(taskDir, result);
      return { ok: false, exitCode: 1, result };
    }

    const rollbackWorkspace = () => {
      const errors = [];
      for (const [absPath, snap] of rollbackSnap.entries()) {
        try {
          const cur = lstatSafe(absPath);
          if (snap.kind === 'missing') {
            if (cur && (cur.isFile() || cur.isSymbolicLink())) {
              fs.unlinkSync(absPath);
            }
          } else if (snap.kind === 'file') {
            if (cur?.isSymbolicLink()) {
              fs.unlinkSync(absPath);
            } else if (cur && cur.isFile()) {
              try { fs.chmodSync(absPath, (cur.mode & 0o7777) | 0o200); } catch { /* ignore */ }
            }
            ensureParentDirsTracked(path.dirname(absPath), repoCwd, createdDirs);
            fs.writeFileSync(absPath, snap.buf);
            if (Number.isInteger(snap.mode)) {
              fs.chmodSync(absPath, snap.mode & 0o7777);
            }
          } else if (snap.kind === 'symlink') {
            if (cur && (cur.isFile() || cur.isSymbolicLink())) {
              fs.unlinkSync(absPath);
            }
            ensureParentDirsTracked(path.dirname(absPath), repoCwd, createdDirs);
            fs.symlinkSync(snap.target, absPath);
          }
        } catch (err) {
          errors.push({ path: absPath, error: err?.message || String(err) });
        }
      }
      const sortedDirs = Array.from(createdDirs).sort((a, b) => b.length - a.length);
      for (const dir of sortedDirs) {
        try {
          if (lstatSafe(dir)?.isDirectory()) {
            fs.rmdirSync(dir);
          }
        } catch (err) {
          if (err?.code !== 'ENOENT' && err?.code !== 'ENOTEMPTY') {
            errors.push({ path: dir, error: err?.message || String(err) });
          }
        }
      }
      return { rolled_back: errors.length === 0, rollback_errors: errors };
    };

    let mutatedWorkspace = false;
    try {
      // Execute prior-integration cleanup: checkout tracked files FIRST before deleting untracked files.
      if (cleanPlan.ok) {
        let checkoutOk = true;
        if (cleanPlan.trackedToRestore.length > 0) {
          const co = runGit(repoCwd, ['checkout', baseCommit, '--', ...cleanPlan.trackedToRestore]);
          if (!co.ok) {
            checkoutOk = false;
            autoClean = { cleaned: false, reason: `git_checkout_failed: ${co.stderr || co.stdout}` };
          } else {
            mutatedWorkspace = true;
          }
        }
        if (checkoutOk) {
          for (const rel of cleanPlan.untrackedToDelete) {
            const safe = assertSafeChildPath(repoCwd, rel, { rejectSymlink: true });
            if (!safe.ok) continue;
            const st = lstatSafe(safe.absPath);
            if (st && !st.isSymbolicLink() && st.isFile()) {
              mutatedWorkspace = true;
              fs.unlinkSync(safe.absPath);
            }
          }
          autoClean = { cleaned: true, restored_files: cleanPlan.allFiles };
        }
      } else {
        autoClean = { cleaned: false, reason: cleanPlan.reason, ...(cleanPlan.file ? { file: cleanPlan.file } : {}) };
      }

      // Verify all current-run patches and untracked copies against post-clean workspace.
      for (const agentId of activeLanes) {
        const patchInfo = currentRunPatches.get(agentId);
        if (patchInfo) {
          const check = runGit(repoCwd, ['apply', '--check', patchInfo.patchFile]);
          if (!check.ok) {
            const rb = mutatedWorkspace ? rollbackWorkspace() : { rolled_back: false, rollback_errors: [] };
            const result = {
              status: 'INTEGRATION_CONFLICT',
              passed: false,
              next_action: 'ESCALATE_TO_DECISION_3B',
              trigger_model_fallback: false,
              allowed_decisions: ['REWORK', 'L2', 'REJECT'],
              auto_clean_status: autoClean,
              ...(mutatedWorkspace ? { rolled_back: rb.rolled_back } : {}),
              ...(rb.rollback_errors.length > 0 ? { rollback_errors: rb.rollback_errors } : {}),
              base_commit: baseCommit,
              integration_branch: wtRes.branchName,
              integration_worktree: intDir,
              integrated_files: wsCheckFiles,
              conflicts: [{ agent_id: agentId, file: 'workspace', reason: `Cannot apply ${agentId} patch to main workspace (auto_clean=${autoClean.reason}): ${check.stderr}` }],
              frozen_violations: [],
              ownership_violations: [],
              integration_test: testResult,
              updated_at: now,
            };
            saveResult(taskDir, result);
            return { ok: false, exitCode: 6, result };
          }
        }
        const untrackedOwned = audits[agentId].untracked_files.filter((f) => audits[agentId].valid_changes.includes(f));
        for (const rel of untrackedOwned) {
          const safeWs = assertSafeChildPath(repoCwd, rel, { rejectSymlink: true });
          if (!safeWs.ok) {
            const rb = mutatedWorkspace ? rollbackWorkspace() : { rolled_back: false, rollback_errors: [] };
            const result = {
              status: 'OWNERSHIP_VIOLATION',
              passed: false,
              auto_clean_status: autoClean,
              ...(mutatedWorkspace ? { rolled_back: rb.rolled_back } : {}),
              ...(rb.rollback_errors.length > 0 ? { rollback_errors: rb.rollback_errors } : {}),
              conflicts: [{ agent_id: agentId, file: rel, reason: safeWs.error }],
              frozen_violations: [],
              ownership_violations: [{ agent_id: agentId, file: rel }],
              updated_at: now,
            };
            saveResult(taskDir, result);
            return { ok: false, exitCode: 3, result };
          }
          const cmp = compareFilesSafe(path.join(intDir, safeWs.relPath), safeWs.absPath);
          if (!cmp.comparable || (cmp.exists && !cmp.equal)) {
            const rb = mutatedWorkspace ? rollbackWorkspace() : { rolled_back: false, rollback_errors: [] };
            const result = {
              status: 'INTEGRATION_CONFLICT',
              passed: false,
              next_action: 'ESCALATE_TO_DECISION_3B',
              trigger_model_fallback: false,
              allowed_decisions: ['REWORK', 'L2', 'REJECT'],
              auto_clean_status: autoClean,
              ...(mutatedWorkspace ? { rolled_back: rb.rolled_back } : {}),
              ...(rb.rollback_errors.length > 0 ? { rollback_errors: rb.rollback_errors } : {}),
              base_commit: baseCommit,
              integration_branch: wtRes.branchName,
              integration_worktree: intDir,
              integrated_files: wsCheckFiles,
              conflicts: [{ agent_id: agentId, file: rel, reason: cmp.reason || 'File already exists with different content in main workspace' }],
              frozen_violations: [],
              ownership_violations: [],
              integration_test: testResult,
              updated_at: now,
            };
            saveResult(taskDir, result);
            return { ok: false, exitCode: 6, result };
          }
        }
      }

      // Apply ONLY current-run patches and newly introduced untracked files.
      for (const agentId of activeLanes) {
        const patchInfo = currentRunPatches.get(agentId);
        if (patchInfo) {
          mutatedWorkspace = true;
          const apply = runGit(repoCwd, ['apply', patchInfo.patchFile]);
          if (!apply.ok) {
            const rb = rollbackWorkspace();
            const result = {
              status: 'INTEGRATION_CONFLICT',
              passed: false,
              next_action: 'ESCALATE_TO_DECISION_3B',
              trigger_model_fallback: false,
              allowed_decisions: ['REWORK', 'L2', 'REJECT'],
              auto_clean_status: autoClean,
              rolled_back: rb.rolled_back,
              ...(rb.rollback_errors.length > 0 ? { rollback_errors: rb.rollback_errors } : {}),
              conflicts: [{ agent_id: agentId, file: 'workspace', reason: apply.stderr }],
              frozen_violations: [],
              ownership_violations: [],
              updated_at: now,
            };
            saveResult(taskDir, result);
            return { ok: false, exitCode: 6, result };
          }
        }
        const untrackedOwned = audits[agentId].untracked_files.filter((f) => audits[agentId].valid_changes.includes(f));
        for (const rel of untrackedOwned) {
          const safeDst = assertSafeChildPath(repoCwd, rel, { rejectSymlink: true });
          const safeSrc = assertSafeChildPath(intDir, rel, { rejectSymlink: true });
          if (!safeDst.ok || !safeSrc.ok) {
            const rb = rollbackWorkspace();
            const result = {
              status: 'OWNERSHIP_VIOLATION',
              passed: false,
              rolled_back: rb.rolled_back,
              ...(rb.rollback_errors.length > 0 ? { rollback_errors: rb.rollback_errors } : {}),
              conflicts: [{ agent_id: agentId, file: rel, reason: safeDst.error || safeSrc.error }],
              frozen_violations: [],
              ownership_violations: [{ agent_id: agentId, file: rel }],
              updated_at: now,
            };
            saveResult(taskDir, result);
            return { ok: false, exitCode: 3, result };
          }
          if (preExistingUntrackedKeys.has(toFsKey(safeDst.relPath))) {
            continue;
          }
          mutatedWorkspace = true;
          ensureParentDirsTracked(path.dirname(safeDst.absPath), repoCwd, createdDirs);
          fs.copyFileSync(safeSrc.absPath, safeDst.absPath);
          appliedUntracked.push(safeDst.relPath);
        }
      }
    } catch (err) {
      const rb = mutatedWorkspace ? rollbackWorkspace() : { rolled_back: false, rollback_errors: [] };
      const result = {
        status: 'INTEGRATION_ERROR',
        passed: false,
        auto_clean_status: autoClean,
        rolled_back: rb.rolled_back,
        ...(rb.rollback_errors.length > 0 ? { rollback_errors: rb.rollback_errors } : {}),
        error: `Workspace apply failed: ${redactSecrets(err?.message || String(err))}`,
        conflicts: [],
        frozen_violations: [],
        ownership_violations: [],
        updated_at: now,
      };
      saveResult(taskDir, result);
      return { ok: false, exitCode: 1, result };
    }

    const deletionSet = new Set();
    for (const rel of wsCheckFiles) {
      const safe = assertSafeChildPath(repoCwd, rel, { rejectSymlink: true });
      if (!safe.ok) continue;
      if (preExistingUntrackedKeys.has(toFsKey(safe.relPath))) continue;
      const h = sha256File(safe.absPath);
      if (h) {
        appliedChecksums[safe.relPath] = h;
      } else if (!lstatSafe(safe.absPath)) {
        const canonicalBase = baseLookup.ok ? baseLookup.map.get(toFsKey(safe.relPath)) : null;
        if (canonicalBase) {
          deletionSet.add(canonicalBase);
        }
      }
    }
    appliedDeletions.push(...deletionSet);
  }

  const finalResult = {
    status: 'INTEGRATED',
    passed: true,
    base_commit: baseCommit,
    integration_branch: wtRes.branchName,
    integration_worktree: intDir,
    integrated_files: Array.from(new Set(appliedFiles)).sort(),
    applied_to_workspace: applyToWorkspace,
    auto_cleaned_prior_integration: Boolean(autoClean.cleaned),
    applied_checksums: appliedChecksums,
    applied_untracked: appliedUntracked,
    applied_deletions: appliedDeletions,
    conflicts: [],
    frozen_violations: [],
    ownership_violations: [],
    integration_test: testResult,
    updated_at: now,
  };
  saveResult(taskDir, finalResult);
  if (applyToWorkspace) {
    saveLastAppliedReceipt(taskDir, finalResult);
  }
  return { ok: true, exitCode: 0, result: finalResult };
}
