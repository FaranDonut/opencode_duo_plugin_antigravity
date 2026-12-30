/**
 * worktree_manager.mjs — Isolated Git worktree and branch management for Restricted Parallel Swarm.
 * Ensures each agent (and integration gate) runs in its own worktree anchored to the exact baseline SHA.
 * Zero runtime dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { restoreWorktreePermissions } from './ownership_guard.mjs';
import { runGit } from './utils.mjs';

const VALID_LANES = new Set(['agent-01', 'agent-02', 'integration']);
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function assertValidTaskId(taskId) {
  const s = typeof taskId === 'string' ? taskId : '';
  if (!s || s === '.' || s === '..' || s.includes('..') || s.endsWith('.') || s.endsWith(' ') || !TASK_ID_RE.test(s)) {
    throw new Error(`Invalid taskId for worktree operation: "${taskId}"`);
  }
  return s;
}

function assertValidLane(lane) {
  if (typeof lane !== 'string' || !VALID_LANES.has(lane)) {
    throw new Error(`Invalid lane for worktree operation: "${lane}"`);
  }
  return lane;
}

function isPathInside(rootDir, targetDir) {
  const base = CASE_INSENSITIVE_FS ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  const target = CASE_INSENSITIVE_FS ? path.resolve(targetDir).toLowerCase() : path.resolve(targetDir);
  const rel = path.relative(base, target);
  return Boolean(rel) && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function pathExistsNoFollow(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
}

export function branchNameFor(taskId, lane) {
  return `duo/${assertValidTaskId(taskId)}/${assertValidLane(lane)}`;
}

export function worktreeDirFor(taskDir, lane) {
  if (!taskDir || typeof taskDir !== 'string') {
    throw new Error('Missing taskDir for worktree operation');
  }
  return path.join(taskDir, 'worktrees', assertValidLane(lane));
}

function unlinkWorktreeDependencies(worktreeDir) {
  if (!worktreeDir) return;
  for (const dirName of ['node_modules', '.venv']) {
    const target = path.join(worktreeDir, dirName);
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) {
        try {
          fs.unlinkSync(target);
        } catch {
          fs.rmdirSync(target);
        }
      }
    } catch {
      // Missing or inaccessible link — ignore safely
    }
  }
}

function linkSingleWorktreeDir(repoCwd, worktreeDir, dirName) {
  const src = path.join(repoCwd, dirName);
  try {
    const srcStat = fs.lstatSync(src);
    if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
      return { linked: false, reason: `no_source_${dirName}` };
    }
  } catch {
    return { linked: false, reason: `no_source_${dirName}` };
  }
  if (runGit(repoCwd, ['ls-files', '--error-unmatch', dirName]).ok) {
    return { linked: false, reason: `tracked_${dirName}` };
  }
  const dst = path.join(worktreeDir, dirName);
  try {
    fs.lstatSync(dst);
    return { linked: false, reason: 'exists' };
  } catch {
    // Does not exist — safe to link
  }
  try {
    fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
    return { linked: true, src, dst };
  } catch (err) {
    return { linked: false, error: err?.message || String(err) };
  }
}

export function linkWorktreeDependencies(repoCwd, worktreeDir, { linkNodeModules = true, linkVenv = true } = {}) {
  const details = {};
  const linkedDirs = [];
  if (linkNodeModules) {
    const nm = linkSingleWorktreeDir(repoCwd, worktreeDir, 'node_modules');
    details.node_modules = nm;
    if (nm.linked) linkedDirs.push('node_modules');
  }
  if (linkVenv) {
    const venv = linkSingleWorktreeDir(repoCwd, worktreeDir, '.venv');
    details['.venv'] = venv;
    if (venv.linked) linkedDirs.push('.venv');
  }
  const primary = details.node_modules || details['.venv'] || { linked: false, reason: 'disabled' };
  return {
    linked: linkedDirs.length > 0,
    linkedDirs,
    details,
    ...(primary.src ? { src: primary.src, dst: primary.dst } : {}),
    ...(linkedDirs.length === 0 && primary.reason ? { reason: primary.reason } : {}),
    ...(linkedDirs.length === 0 && primary.error ? { error: primary.error } : {}),
  };
}

function isSafeWorktreeRemovalTarget(repoCwd, worktreeDir, { taskDir = null } = {}) {
  if (!repoCwd || typeof repoCwd !== 'string' || !worktreeDir || typeof worktreeDir !== 'string') {
    return false;
  }
  const repoResolved = path.resolve(repoCwd);
  const duoLoopRoot = path.resolve(repoResolved, '.duo-loop');
  const resolved = path.resolve(worktreeDir);
  const root = path.parse(resolved).root;
  if (resolved === root || resolved === repoResolved) return false;
  const laneName = path.basename(resolved);
  const parentName = path.basename(path.dirname(resolved));
  if (!VALID_LANES.has(laneName) || parentName !== 'worktrees') return false;

  const allowedRoot = taskDir ? path.resolve(taskDir) : duoLoopRoot;
  if (!isPathInside(allowedRoot, resolved)) return false;
  if (!isPathInside(duoLoopRoot, resolved)) return false;

  // Walk from .duo-loop down to target rejecting any symlink/junction segment.
  const relFromDuo = path.relative(duoLoopRoot, resolved);
  let cur = duoLoopRoot;
  try {
    if (fs.lstatSync(duoLoopRoot).isSymbolicLink()) return false;
    for (const seg of relFromDuo.split(/[\\/]+/).filter(Boolean)) {
      cur = path.join(cur, seg);
      if (fs.lstatSync(cur).isSymbolicLink()) return false;
    }
  } catch {
    return false;
  }
  return true;
}

export function removeWorktree(repoCwd, worktreeDir, branchName = null, { deleteBranch = false, taskDir = null } = {}) {
  const existed = Boolean(worktreeDir) && pathExistsNoFollow(worktreeDir);
  let removeError = null;
  if (existed) {
    // Always unlink dependency junctions/symlinks (node_modules, .venv) BEFORE walking permissions or removing worktree
    unlinkWorktreeDependencies(worktreeDir);
    restoreWorktreePermissions(worktreeDir);
    const rm = runGit(repoCwd, ['worktree', 'remove', '--force', worktreeDir]);
    if (!rm.ok && pathExistsNoFollow(worktreeDir)) {
      if (isSafeWorktreeRemovalTarget(repoCwd, worktreeDir, { taskDir })) {
        try {
          fs.rmSync(worktreeDir, { recursive: true, force: true });
        } catch (err) {
          removeError = err?.message || String(err);
        }
      } else {
        removeError = `Refused unsafe worktree removal target: "${worktreeDir}" (${rm.stderr || rm.stdout || `exit ${rm.status}`})`;
      }
    }
  }
  runGit(repoCwd, ['worktree', 'prune']);
  let branchDeleted = false;
  if (deleteBranch && branchName) {
    const brRes = runGit(repoCwd, ['branch', '-D', branchName]);
    branchDeleted = brRes.ok;
  }
  const stillExists = Boolean(worktreeDir) && pathExistsNoFollow(worktreeDir);
  const removed = existed && !stillExists;
  if (stillExists && !removeError) {
    removeError = `Worktree directory still exists after removal attempt: "${worktreeDir}"`;
  }
  return {
    ok: !stillExists && !removeError,
    existed,
    removed,
    branch_deleted: branchDeleted,
    ...(removeError ? { error: removeError } : {}),
  };
}

export function ensureAgentWorktree(repoCwd, taskDir, taskId, lane, baseCommit, { clean = false, linkDeps = true, linkVenv = linkDeps } = {}) {
  if (!baseCommit || typeof baseCommit !== 'string' || baseCommit.startsWith('-')) {
    return { ok: false, error: 'Missing or invalid baseline commit SHA for worktree creation' };
  }
  let worktreeDir;
  let branchName;
  try {
    worktreeDir = worktreeDirFor(taskDir, lane);
    branchName = branchNameFor(taskId, lane);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
  fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });

  if (!clean && pathExistsNoFollow(worktreeDir) && pathExistsNoFollow(path.join(worktreeDir, '.git'))) {
    const headRes = runGit(worktreeDir, ['rev-parse', 'HEAD']);
    const branchRes = runGit(worktreeDir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const onExpectedBranch = branchRes.ok && branchRes.stdout === branchName;
    const isAncestor = headRes.ok && (
      headRes.stdout === baseCommit ||
      runGit(repoCwd, ['merge-base', '--is-ancestor', baseCommit, headRes.stdout]).ok
    );
    if (onExpectedBranch && isAncestor) {
      const deps = (linkDeps || linkVenv)
        ? linkWorktreeDependencies(repoCwd, worktreeDir, { linkNodeModules: Boolean(linkDeps), linkVenv: Boolean(linkVenv) })
        : { linked: false, linkedDirs: [], reason: 'disabled' };
      return {
        ok: true,
        reused: true,
        worktreeDir,
        branchName,
        headCommit: headRes.stdout,
        baseCommit,
        depsLinked: Boolean(deps.linked),
        linkedDirs: deps.linkedDirs || [],
      };
    }
  }

  // Create fresh isolated worktree anchored to the exact baseline SHA.
  const rmRes = removeWorktree(repoCwd, worktreeDir, branchName, { deleteBranch: false, taskDir });
  if (!rmRes.ok) {
    return {
      ok: false,
      error: `Failed to clear prior worktree for ${lane}: ${rmRes.error}`,
    };
  }
  const addRes = runGit(repoCwd, ['worktree', 'add', '-B', branchName, worktreeDir, baseCommit]);
  if (!addRes.ok) {
    return {
      ok: false,
      error: `git worktree add failed for ${lane}: ${addRes.stderr || addRes.stdout}`,
    };
  }

  const headCheck = runGit(worktreeDir, ['rev-parse', 'HEAD']);
  if (!headCheck.ok || headCheck.stdout !== baseCommit) {
    return {
      ok: false,
      error: `Worktree HEAD mismatch for ${lane}: expected ${baseCommit}, got ${headCheck.stdout}`,
    };
  }

  const deps = (linkDeps || linkVenv)
    ? linkWorktreeDependencies(repoCwd, worktreeDir, { linkNodeModules: Boolean(linkDeps), linkVenv: Boolean(linkVenv) })
    : { linked: false, linkedDirs: [], reason: 'disabled' };
  return {
    ok: true,
    reused: false,
    worktreeDir,
    branchName,
    headCommit: headCheck.stdout,
    baseCommit,
    depsLinked: Boolean(deps.linked),
    linkedDirs: deps.linkedDirs || [],
  };
}

export function cleanupTaskWorktrees(repoCwd, taskDir, taskId, { deleteBranches = false } = {}) {
  try {
    assertValidTaskId(taskId);
  } catch (err) {
    return { ok: false, removed: [], errors: [err?.message || String(err)] };
  }
  const removed = [];
  const errors = [];
  for (const lane of ['agent-01', 'agent-02', 'integration']) {
    const wt = worktreeDirFor(taskDir, lane);
    const br = branchNameFor(taskId, lane);
    const res = removeWorktree(repoCwd, wt, br, { deleteBranch: deleteBranches, taskDir });
    if (!res.ok) {
      errors.push(`${lane}: ${res.error}`);
    } else if (res.existed && res.removed) {
      removed.push({ lane, worktree: wt, branch: br, branch_deleted: res.branch_deleted });
    }
  }
  return { ok: errors.length === 0, removed, errors };
}
