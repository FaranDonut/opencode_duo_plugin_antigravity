/**
 * ownership_guard.mjs — Immutable exact-file ownership validation, OS-level read-only protection,
 * and comprehensive Git change auditing (modifications, additions, deletions, renames, untracked).
 * Zero runtime dependencies.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WIN_PY_STUB_RE = /windowsapps[\\/]+python[\d.]*\.exe$/i;

function resolveSyntaxPython(rootDir) {
  const isWin = process.platform === 'win32';
  const local = isWin
    ? [path.join(rootDir, '.venv', 'Scripts', 'python.exe'), path.join(rootDir, 'venv', 'Scripts', 'python.exe'), process.env.CONDA_PREFIX ? path.join(process.env.CONDA_PREFIX, 'python.exe') : '']
    : [path.join(rootDir, '.venv', 'bin', 'python'), path.join(rootDir, 'venv', 'bin', 'python'), process.env.CONDA_PREFIX ? path.join(process.env.CONDA_PREFIX, 'bin', 'python') : ''];
  for (const c of local) {
    if (c && fs.existsSync(c) && !(isWin && WIN_PY_STUB_RE.test(c))) return c;
  }
  if (isWin) {
    const loc = spawnSync('where.exe', ['python'], { encoding: 'utf8', shell: false, windowsHide: true });
    if (loc.status === 0 && loc.stdout) {
      for (const line of loc.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        if (!WIN_PY_STUB_RE.test(line) && fs.existsSync(line)) return line;
      }
    }
    const home = process.env.USERPROFILE || '';
    for (const c of [path.join(home, 'miniconda3', 'python.exe'), path.join(home, 'anaconda3', 'python.exe')]) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }
  return 'python3';
}

const WILDCARD_RE = /[*?[\]{}]/;
const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_DRIVE_REL_RE = /^[A-Za-z]:/;
const WIN_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const GIT_MAX_BUFFER = 25 * 1024 * 1024;

export function normalizeRelPath(p) {
  let s = String(p || '').normalize('NFC').replace(/\\/g, '/').replace(/\/+/g, '/').trim();
  if (s === '/') return '/';
  const hasTrailingSlash = s.length > 1 && s.endsWith('/');
  if (s === './') return '';
  const parts = s.split('/');
  const collapsed = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === '.') continue;
    if (part === '' && i > 0) continue;
    collapsed.push(part);
  }
  s = collapsed.join('/');
  if (hasTrailingSlash && s && !s.endsWith('/')) s += '/';
  return s;
}

function isInsideRoot(rootPath, candidatePath, { allowEqual = false } = {}) {
  const base = CASE_INSENSITIVE_FS ? rootPath.toLowerCase() : rootPath;
  const cand = CASE_INSENSITIVE_FS ? candidatePath.toLowerCase() : candidatePath;
  const rel = path.relative(base, cand);
  if (allowEqual && (!rel || rel === '.')) return true;
  return Boolean(rel) && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function assertSafeChildPath(rootDir, relPath, { rejectSymlink = true } = {}) {
  if (!rootDir || typeof rootDir !== 'string') {
    return { ok: false, error: 'Missing root directory' };
  }
  if (typeof relPath !== 'string') {
    return { ok: false, error: 'Unsafe non-string path rejected' };
  }
  const raw = relPath.trim();
  if (
    !raw ||
    raw.includes('\0') ||
    raw.includes(':') ||
    path.isAbsolute(raw) ||
    WIN_ABS_RE.test(raw) ||
    WIN_DRIVE_REL_RE.test(raw)
  ) {
    return { ok: false, error: `Unsafe path rejected: "${raw}"` };
  }
  const rawSegs = relPath.normalize('NFC').replace(/\\/g, '/').split('/');
  if (rawSegs.some((seg) => seg !== '' && seg !== '.' && seg !== '..' && (seg.endsWith('.') || seg.endsWith(' ')))) {
    return { ok: false, error: `Unsafe trailing dot/space segment rejected: "${relPath}"` };
  }
  const rootResolved = path.resolve(rootDir);
  const targetResolved = path.resolve(rootResolved, raw);
  const rel = path.relative(rootResolved, targetResolved);
  if (!isInsideRoot(rootResolved, targetResolved, { allowEqual: false })) {
    return { ok: false, error: `Path escapes root directory: "${raw}"` };
  }
  if (rejectSymlink) {
    let rootReal = rootResolved;
    try {
      rootReal = fs.realpathSync(rootResolved);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, error: `Cannot resolve root directory: ${err?.message || err}` };
      }
    }
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    let current = rootResolved;
    let deepestExisting = rootResolved;
    for (const seg of segments) {
      current = path.join(current, seg);
      let stat;
      try {
        stat = fs.lstatSync(current);
      } catch (err) {
        if (err?.code === 'ENOENT') break;
        return { ok: false, error: `Cannot stat path segment "${seg}" in "${raw}": ${err?.message || err}` };
      }
      if (stat.isSymbolicLink()) {
        return { ok: false, error: `Symlink/junction rejected at "${seg}" in "${raw}"` };
      }
      deepestExisting = current;
    }
    if (deepestExisting !== rootResolved) {
      let ancestorReal;
      try {
        ancestorReal = fs.realpathSync(deepestExisting);
      } catch (err) {
        return { ok: false, error: `Cannot resolve realpath for "${raw}": ${err?.message || err}` };
      }
      if (!isInsideRoot(rootReal, ancestorReal, { allowEqual: false })) {
        return { ok: false, error: `Resolved path escapes root directory: "${raw}"` };
      }
    }
  }
  return { ok: true, absPath: targetResolved, relPath: normalizeRelPath(rel) };
}

export function isFrozenMatch(filePath, frozenRules = []) {
  const norm = normalizeRelPath(filePath);
  if (!norm || toKey(norm).startsWith('.duo-loop/')) return false;
  const targetKey = toKey(norm);
  return frozenRules.some((rawRule) => {
    const rule = normalizeRelPath(rawRule);
    if (!rule) return false;
    return targetKey === toKey(rule);
  });
}

export function validateFrozenFiles(frozenFiles = []) {
  const errors = [];
  const normalized = [];
  if (!Array.isArray(frozenFiles)) {
    return { ok: false, errors: ['frozen_files must be an array of exact file paths'], normalized: [] };
  }
  const seen = new Set();
  for (const rawFile of frozenFiles) {
    const check = validateExactEditablePath(rawFile, 'frozen_files');
    if (!check.ok) {
      errors.push(check.error);
      continue;
    }
    const key = toKey(check.norm);
    if (seen.has(key)) {
      errors.push(`frozen_files: duplicate exact file path: "${check.norm}"`);
      continue;
    }
    seen.add(key);
    normalized.push(check.norm);
  }
  return { ok: errors.length === 0, errors, normalized };
}

function validateExactEditablePath(raw, agentId) {
  if (typeof raw !== 'string') {
    return { ok: false, error: `${agentId}: non-string path not allowed in editable_files` };
  }
  if (raw.includes('\0')) {
    return { ok: false, error: `${agentId}: NUL byte not allowed in editable_files: "${raw}"` };
  }
  const rawTrim = raw.trim();
  if (!rawTrim) return { ok: false, error: `${agentId}: empty path in editable_files` };
  if (WIN_DRIVE_REL_RE.test(rawTrim) || WIN_ABS_RE.test(rawTrim)) {
    return { ok: false, error: `${agentId}: drive/absolute path not allowed in editable_files: "${raw}"` };
  }
  if (rawTrim.includes(':')) {
    return { ok: false, error: `${agentId}: colon/ADS path not allowed in editable_files: "${raw}"` };
  }
  const rawSegs = raw.normalize('NFC').replace(/\\/g, '/').split('/');
  if (rawSegs.some((seg) => seg !== '' && seg !== '.' && seg !== '..' && (seg.endsWith('.') || seg.endsWith(' ')))) {
    return { ok: false, error: `${agentId}: trailing dot/space segment not allowed in editable_files: "${raw}"` };
  }
  const norm = normalizeRelPath(rawTrim);
  if (!norm) return { ok: false, error: `${agentId}: empty path in editable_files` };
  if (WILDCARD_RE.test(norm)) {
    return { ok: false, error: `${agentId}: wildcard not allowed in editable_files: "${raw}"` };
  }
  if (norm.endsWith('/')) {
    return { ok: false, error: `${agentId}: directory path not allowed (use exact file path): "${raw}"` };
  }
  if (norm.startsWith('/')) {
    return { ok: false, error: `${agentId}: absolute path not allowed in editable_files: "${raw}"` };
  }
  const parts = norm.split('/');
  if (parts.some((seg) => seg === '..' || seg === '.')) {
    return { ok: false, error: `${agentId}: relative traversal not allowed in editable_files: "${raw}"` };
  }
  if (parts.some((seg) => seg.toLowerCase() === '.git')) {
    return { ok: false, error: `${agentId}: .git path not allowed in editable_files: "${raw}"` };
  }
  if (parts.some((seg) => seg.toLowerCase() === '.duo-loop')) {
    return { ok: false, error: `${agentId}: .duo-loop path not allowed in editable_files: "${raw}"` };
  }
  if (parts.some((seg) => WIN_RESERVED_DEVICE_RE.test(seg))) {
    return { ok: false, error: `${agentId}: reserved Windows device name not allowed in editable_files: "${raw}"` };
  }
  return { ok: true, norm };
}

function normalizeCmd(cmd) {
  return typeof cmd === 'string' && cmd.trim() ? cmd.trim() : null;
}

export function computeOwnershipDigest(normalizedManifest) {
  const isSingle = normalizedManifest?.mode === 'single';
  const isCoreFirst = normalizedManifest?.execution_profile === 'core-first';
  const lanes = isSingle ? ['agent-01'] : ['agent-01', 'agent-02'];
  const canonical = isSingle ? { mode: 'single' } : {};
  if (isCoreFirst) {
    canonical.execution_profile = 'core-first';
    canonical.phase1b_core_files = [...(normalizedManifest?.phase1b_core_files || [])].map(normalizeRelPath).sort();
  }
  for (const agentId of lanes) {
    const lane = normalizedManifest?.[agentId] || {};
    const entry = {
      primary_model: String(lane.primary_model || ''),
      editable_files: [...(lane.editable_files || [])].map(normalizeRelPath).sort(),
      self_test_cmd: normalizeCmd(lane.self_test_cmd),
    };
    if (Array.isArray(lane.batches) && lane.batches.length > 0) {
      entry.batches = lane.batches.map((b) => ({
        id: String(b.id || ''),
        editable_files: [...(b.editable_files || [])].map(normalizeRelPath).sort(),
        self_test_cmd: normalizeCmd(b.self_test_cmd),
      }));
    }
    canonical[agentId] = entry;
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

export function validateOwnershipManifest(manifest, frozenFiles = []) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, errors: ['ownership.json must be a JSON object'], normalized: null, sha256: null, mode: 'dual', execution_profile: 'full-swarm', phase1b_core_files: [], lanes: [] };
  }

  const rawMode = manifest.mode === undefined ? 'dual' : (typeof manifest.mode === 'string' ? manifest.mode.trim().toLowerCase() : '');
  if (rawMode !== 'dual' && rawMode !== 'single') {
    return { ok: false, errors: [`Invalid ownership.json "mode": "${manifest.mode}". Use "dual" or "single".`], normalized: null, sha256: null, mode: 'dual', execution_profile: 'full-swarm', phase1b_core_files: [], lanes: [] };
  }
  const rawProfile = manifest.execution_profile === undefined
    ? 'full-swarm'
    : (typeof manifest.execution_profile === 'string' ? manifest.execution_profile.trim().toLowerCase() : '');
  if (rawProfile !== 'full-swarm' && rawProfile !== 'core-first') {
    return { ok: false, errors: [`Invalid ownership.json "execution_profile": "${manifest.execution_profile}". Use "full-swarm" or "core-first".`], normalized: null, sha256: null, mode: rawMode, execution_profile: 'full-swarm', phase1b_core_files: [], lanes: [] };
  }
  const isSingle = rawMode === 'single';
  const isCoreFirst = rawProfile === 'core-first';
  const lanes = isSingle ? ['agent-01'] : ['agent-01', 'agent-02'];
  if (isSingle && manifest['agent-02']) {
    errors.push('ownership.json mode "single" must not define "agent-02"');
  }
  if (isSingle && isCoreFirst) {
    errors.push('ownership.json execution_profile "core-first" requires "mode": "dual"');
  }

  const frozenCheck = validateFrozenFiles(Array.isArray(frozenFiles) ? frozenFiles : []);
  if (!frozenCheck.ok) {
    errors.push(...frozenCheck.errors);
  }
  const frozenNorm = frozenCheck.normalized;

  const cleanCoreFiles = [];
  const coreKeySet = new Set();
  if (!isCoreFirst && manifest.phase1b_core_files !== undefined) {
    if (!Array.isArray(manifest.phase1b_core_files) || manifest.phase1b_core_files.length > 0) {
      errors.push('ownership.json "phase1b_core_files" requires "execution_profile": "core-first"');
    }
  } else if (isCoreFirst) {
    if (!Array.isArray(manifest.phase1b_core_files) || manifest.phase1b_core_files.length === 0) {
      errors.push('ownership.json execution_profile "core-first" requires a non-empty "phase1b_core_files" array');
    } else {
      for (const rawCore of manifest.phase1b_core_files) {
        const check = validateExactEditablePath(rawCore, 'phase1b_core_files');
        if (!check.ok) {
          errors.push(check.error);
          continue;
        }
        const key = toKey(check.norm);
        if (coreKeySet.has(key)) {
          errors.push(`phase1b_core_files: duplicate exact file path: "${check.norm}"`);
          continue;
        }
        coreKeySet.add(key);
        if (!isFrozenMatch(check.norm, frozenNorm)) {
          errors.push(`phase1b_core_files: "${check.norm}" must also be listed in frozen_files so Phase 2 lanes cannot modify core code`);
          continue;
        }
        cleanCoreFiles.push(check.norm);
      }
    }
  }

  const normalized = isSingle ? { mode: 'single' } : {};
  if (isCoreFirst) {
    normalized.execution_profile = 'core-first';
    normalized.phase1b_core_files = cleanCoreFiles;
  }
  const seenGlobal = new Map();

  for (const agentId of lanes) {
    const entry = manifest[agentId];
    if (!entry || typeof entry !== 'object') {
      errors.push(`Missing required lane object "${agentId}" in ownership.json`);
      continue;
    }
    const primaryModel = typeof entry.primary_model === 'string' ? entry.primary_model.trim() : '';
    if (!primaryModel) {
      errors.push(`${agentId}: missing or empty "primary_model"`);
    }
    if (!Array.isArray(entry.editable_files) || entry.editable_files.length === 0) {
      errors.push(`${agentId}: "editable_files" must be a non-empty array of exact file paths`);
      continue;
    }

    const cleanFiles = [];
    const seenLocal = new Set();
    for (const rawFile of entry.editable_files) {
      const check = validateExactEditablePath(rawFile, agentId);
      if (!check.ok) {
        errors.push(check.error);
        continue;
      }
      const key = toKey(check.norm);
      if (seenLocal.has(key)) {
        errors.push(`${agentId}: duplicate path in editable_files: "${check.norm}"`);
        continue;
      }
      seenLocal.add(key);

      if (seenGlobal.has(key)) {
        errors.push(`Ownership overlap: "${check.norm}" is assigned to both ${seenGlobal.get(key)} and ${agentId}`);
        continue;
      }
      seenGlobal.set(key, agentId);

      if (coreKeySet.has(key)) {
        errors.push(`Ownership overlap: "${check.norm}" (${agentId}) overlaps with phase1b_core_files`);
        continue;
      }

      if (isFrozenMatch(check.norm, frozenNorm)) {
        errors.push(`Frozen conflict: "${check.norm}" (${agentId}) overlaps with frozen_files`);
        continue;
      }
      cleanFiles.push(check.norm);
    }

    const selfTestCmd = normalizeCmd(entry.self_test_cmd);

    let normalizedBatches = null;
    if (entry.batches !== undefined) {
      if (!Array.isArray(entry.batches) || entry.batches.length === 0) {
        errors.push(`${agentId}: "batches" must be a non-empty array when provided`);
      } else {
        const laneAllowSet = new Set(cleanFiles.map((f) => toKey(f)));
        const seenInBatches = new Set();
        const batchIds = new Set();
        const cleanBatches = [];
        for (let bIdx = 0; bIdx < entry.batches.length; bIdx += 1) {
          const rawB = entry.batches[bIdx];
          if (!rawB || typeof rawB !== 'object') {
            errors.push(`${agentId}: batches[${bIdx}] must be an object`);
            continue;
          }
          const bId = typeof rawB.id === 'string' && rawB.id.trim()
            ? rawB.id.trim()
            : `batch-${String(bIdx + 1).padStart(2, '0')}`;
          if (!/^[A-Za-z0-9._-]+$/.test(bId) || bId === '.' || bId === '..' || bId.includes('..')) {
            errors.push(`${agentId}: invalid batch id "${bId}"`);
            continue;
          }
          const bIdKey = CASE_INSENSITIVE_FS ? bId.toLowerCase() : bId;
          if (batchIds.has(bIdKey)) {
            errors.push(`${agentId}: duplicate batch id "${bId}"`);
            continue;
          }
          batchIds.add(bIdKey);
          if (!Array.isArray(rawB.editable_files) || rawB.editable_files.length === 0) {
            errors.push(`${agentId}: batch "${bId}" must have a non-empty editable_files array`);
            continue;
          }
          const bFiles = [];
          for (const rawBF of rawB.editable_files) {
            const check = validateExactEditablePath(rawBF, `${agentId}/${bId}`);
            if (!check.ok) {
              errors.push(check.error);
              continue;
            }
            const bKey = toKey(check.norm);
            if (!laneAllowSet.has(bKey)) {
              errors.push(`${agentId}/${bId}: file "${check.norm}" is not in ${agentId}.editable_files`);
              continue;
            }
            if (seenInBatches.has(bKey)) {
              errors.push(`${agentId}/${bId}: file "${check.norm}" is already assigned to another batch`);
              continue;
            }
            seenInBatches.add(bKey);
            bFiles.push(check.norm);
          }
          const bTest = normalizeCmd(rawB.self_test_cmd);
          cleanBatches.push({
            id: bId,
            label: typeof rawB.label === 'string' && rawB.label.trim() ? rawB.label.trim() : `Batch ${bIdx + 1}/${entry.batches.length}`,
            editable_files: bFiles,
            ...(bTest ? { self_test_cmd: bTest } : {}),
          });
        }
        // Verify full coverage of the lane's editable_files.
        for (const f of cleanFiles) {
          const fKey = toKey(f);
          if (!seenInBatches.has(fKey)) {
            errors.push(`${agentId}: file "${f}" is missing from explicit "batches" coverage`);
          }
        }
        normalizedBatches = cleanBatches;
      }
    }

    normalized[agentId] = {
      primary_model: primaryModel,
      editable_files: cleanFiles,
      ...(selfTestCmd ? { self_test_cmd: selfTestCmd } : {}),
      ...(normalizedBatches ? { batches: normalizedBatches } : {}),
    };
  }

  if (errors.length > 0) {
    return { ok: false, errors, normalized: null, sha256: null, mode: rawMode, execution_profile: rawProfile, phase1b_core_files: [], lanes };
  }

  const sha256 = computeOwnershipDigest(normalized);
  return { ok: true, errors: [], normalized, sha256, mode: rawMode, execution_profile: rawProfile, phase1b_core_files: cleanCoreFiles, lanes };
}

function runGitBuf(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status ?? -1,
    stdout: res.stdout || '',
    stderr: (res.stderr || res.error?.message || '').toString('utf8').trim(),
  };
}

function toKey(relPath) {
  const norm = normalizeRelPath(relPath);
  return CASE_INSENSITIVE_FS ? norm.toLowerCase() : norm;
}

export function applyWorktreeWriteProtection(worktreeDir, editableFiles = []) {
  const allowSet = new Set(editableFiles.map(toKey));
  const trackedRes = runGitBuf(worktreeDir, ['ls-files', '-z']);
  if (!trackedRes.ok) {
    return { ok: false, protected_count: 0, writable_count: 0, error: trackedRes.stderr || `git ls-files exit ${trackedRes.status}` };
  }

  let protectedCount = 0;
  let writableCount = 0;
  const files = trackedRes.stdout.split('\0').filter(Boolean);

  for (const relRaw of files) {
    const rel = normalizeRelPath(relRaw);
    const relKey = toKey(rel);
    if (!rel || relKey.startsWith('.git/') || relKey.startsWith('.duo-loop/')) continue;
    const safe = assertSafeChildPath(worktreeDir, rel, { rejectSymlink: true });
    if (!safe.ok) continue;
    try {
      const stat = fs.lstatSync(safe.absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const curMode = stat.mode & 0o777;
      if (allowSet.has(relKey)) {
        const nextMode = curMode | 0o200;
        if (curMode !== nextMode) fs.chmodSync(safe.absPath, nextMode);
        writableCount += 1;
      } else {
        const nextMode = curMode & ~0o222;
        if (curMode !== nextMode) fs.chmodSync(safe.absPath, nextMode);
        protectedCount += 1;
      }
    } catch {
      // Best-effort OS-level guard; git audit remains mandatory secondary gate.
    }
  }

  return { ok: true, protected_count: protectedCount, writable_count: writableCount };
}

export function restoreWorktreePermissions(worktreeDir) {
  if (!worktreeDir) return { restored: 0 };
  let rootStat;
  try {
    rootStat = fs.lstatSync(worktreeDir);
  } catch {
    return { restored: 0 };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { restored: 0 };

  let restored = 0;
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const nameLower = entry.name.toLowerCase();
      if (nameLower === '.git' || nameLower === '.duo-loop' || nameLower === 'node_modules' || nameLower === '.venv') continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(full);
      } else if (stat.isFile()) {
        try {
          const curMode = stat.mode & 0o777;
          const nextMode = curMode | 0o200;
          if (curMode !== nextMode) fs.chmodSync(full, nextMode);
          restored += 1;
        } catch {
          // Ignore unreadable/locked entries
        }
      }
    }
  };
  walk(worktreeDir);
  return { restored };
}

export function auditWorktreeChanges(worktreeDir, baseCommit, editableFiles = [], frozenFiles = []) {
  const allowSet = new Set(editableFiles.map(toKey));
  const frozenNorm = Array.isArray(frozenFiles) ? frozenFiles.map(normalizeRelPath).filter(Boolean) : [];
  const details = [];
  const errors = [];
  const touchedSet = new Set();
  const modifiedFiles = [];
  const addedFiles = [];
  const deletedFiles = [];
  const renamedFiles = [];
  const untrackedFiles = [];
  const frozenViolations = new Set();
  const ownershipViolations = new Set();

  let nodeModulesIsLink = false;
  try {
    nodeModulesIsLink = fs.lstatSync(path.join(worktreeDir, 'node_modules')).isSymbolicLink();
  } catch {
    nodeModulesIsLink = false;
  }
  let venvIsLink = false;
  try {
    venvIsLink = fs.lstatSync(path.join(worktreeDir, '.venv')).isSymbolicLink();
  } catch {
    venvIsLink = false;
  }

  const checkPath = (relRaw, { isTracked = false } = {}) => {
    const norm = normalizeRelPath(relRaw);
    if (!norm || toKey(norm).startsWith('.duo-loop/')) return null;
    const normKey = toKey(norm);
    // Do not suppress tracked changes or frozen matches even if node_modules/.venv was replaced with a symlink.
    if (
      nodeModulesIsLink &&
      !isTracked &&
      (normKey === 'node_modules' || normKey.startsWith('node_modules/')) &&
      !isFrozenMatch(norm, frozenNorm)
    ) {
      return null;
    }
    if (
      venvIsLink &&
      !isTracked &&
      (normKey === '.venv' || normKey.startsWith('.venv/')) &&
      !isFrozenMatch(norm, frozenNorm)
    ) {
      return null;
    }
    if (isFrozenMatch(norm, frozenNorm)) {
      frozenViolations.add(norm);
    } else if (!allowSet.has(normKey)) {
      ownershipViolations.add(norm);
    }
    touchedSet.add(norm);
    return norm;
  };

  if (baseCommit) {
    if (typeof baseCommit !== 'string' || baseCommit.startsWith('-')) {
      errors.push(`Invalid baseCommit rejected: "${baseCommit}"`);
    } else {
      const diffRes = runGitBuf(worktreeDir, ['diff', '--name-status', '-M', '-z', baseCommit, '--']);
      if (!diffRes.ok) {
        errors.push(`git diff failed: ${diffRes.stderr || `exit ${diffRes.status}`}`);
      } else if (diffRes.stdout) {
        const tokens = diffRes.stdout.split('\0').filter((t) => t.length > 0);
        let i = 0;
        while (i < tokens.length) {
          const statusCode = tokens[i];
          i += 1;
          const kind = statusCode[0];
          if (kind === 'R' || kind === 'C') {
            if (i + 1 >= tokens.length) {
              errors.push(`Truncated git diff rename/copy output for status "${statusCode}"`);
              break;
            }
            const oldPath = tokens[i];
            const newPath = tokens[i + 1];
            i += 2;
            const normOld = checkPath(oldPath, { isTracked: true });
            const normNew = checkPath(newPath, { isTracked: true });
            if (normOld || normNew) {
              renamedFiles.push({ from: normOld, to: normNew, status: statusCode });
              details.push({ status: statusCode, path: normNew || normOld, from: normOld, to: normNew });
            }
          } else {
            if (i >= tokens.length) {
              errors.push(`Truncated git diff output for status "${statusCode}"`);
              break;
            }
            const filePath = tokens[i];
            i += 1;
            const norm = checkPath(filePath, { isTracked: true });
            if (!norm) continue;
            details.push({ status: statusCode, path: norm });
            if (kind === 'A') addedFiles.push(norm);
            else if (kind === 'D') deletedFiles.push(norm);
            else modifiedFiles.push(norm);
          }
        }
      }
    }
  }

  const untrackedRes = runGitBuf(worktreeDir, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!untrackedRes.ok) {
    errors.push(`git ls-files failed: ${untrackedRes.stderr || `exit ${untrackedRes.status}`}`);
  } else if (untrackedRes.stdout) {
    for (const relRaw of untrackedRes.stdout.split('\0')) {
      if (!relRaw) continue;
      const norm = checkPath(relRaw, { isTracked: false });
      if (!norm) continue;
      untrackedFiles.push(norm);
      details.push({ status: '??', path: norm });
    }
  }

  const changedFiles = Array.from(touchedSet).sort();
  const frozenList = Array.from(frozenViolations).sort();
  const ownershipList = Array.from(ownershipViolations).sort();
  const validChanges = changedFiles.filter(
    (f) => !frozenViolations.has(f) && !ownershipViolations.has(f)
  );
  const errorMsg = errors.length > 0 ? errors.join('; ') : null;

  return {
    ok: errors.length === 0,
    error: errorMsg,
    audit_error: errorMsg,
    errors,
    changed_files: changedFiles,
    valid_changes: validChanges,
    modified_files: modifiedFiles,
    added_files: addedFiles,
    deleted_files: deletedFiles,
    renamed_files: renamedFiles,
    untracked_files: untrackedFiles,
    frozen_violations: frozenList,
    ownership_violations: ownershipList,
    details,
  };
}

export const DEFAULT_MAX_FILES_PER_LANE = 8;
export const DEFAULT_MAX_LOC_PER_LANE = 2500;
export const DEFAULT_MAX_HANDOFF_CHARS = 12000;
export const DEFAULT_WARN_SKEW_RATIO = 0.70;
export const DEFAULT_BLOCK_SKEW_RATIO = 0.85;
export const DEFAULT_CORE_TARGET_RATIO = 0.50;
export const DEFAULT_CORE_WARN_RATIO = 0.55;
export const DEFAULT_CORE_MAX_RATIO = 0.60;
export const DEFAULT_CORE_MIN_LANE_RATIO = 0.20;

const CODE_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|mts|cts)$/i;
const RESOLVE_EXTS = [
  '.mjs', '.js', '.ts', '.tsx', '.jsx', '.cjs', '.mts', '.cts',
  '/index.mjs', '/index.js', '/index.ts', '/index.tsx', '/index.jsx', '/index.cjs',
];

function stripCommentsAndNonImportStrings(sourceText) {
  const s = String(sourceText || '');
  const len = s.length;
  let out = '';
  let i = 0;

  while (i < len) {
    const ch = s[i];
    const next = i + 1 < len ? s[i + 1] : '';

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && s[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(s[i] === '*' && s[i + 1] === '/')) {
        if (s[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '`') {
      // Blank template literal contents so import-like prose inside strings never triggers false positives.
      i += 1;
      while (i < len && s[i] !== '`') {
        if (s[i] === '\\' && i + 1 < len) {
          if (s[i + 1] === '\n') out += '\n';
          i += 2;
          continue;
        }
        if (s[i] === '\n') out += '\n';
        i += 1;
      }
      i += 1;
      out += '""';
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const tail = out.slice(-40);
      const isImportPos = /\b(?:from|import|export)\s*$/.test(tail) || /\b(?:import|require)\s*\(\s*$/.test(tail);
      let j = i + 1;
      while (j < len && s[j] !== quote && s[j] !== '\n') {
        if (s[j] === '\\' && j + 1 < len) j += 2;
        else j += 1;
      }
      if (isImportPos) {
        out += s.slice(i, Math.min(len, j + 1));
      } else {
        out += '""';
      }
      i = j < len ? j + 1 : len;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function scanRelativeImportSpecifiers(sourceText) {
  const cleaned = stripCommentsAndNonImportStrings(sourceText);
  const specs = new Set();
  const patterns = [
    // Disjoint linear-time patterns prevent O(n^2) backtracking on large files.
    /\b(?:import|export)\s+['"](\.\.?\/[^'"]+)['"]/g,
    /\b(?:import|export)\s+(?:type\s+)?(?:\*\s+(?:as\s+[\w$]+\s+)?|[\w$]+(?:\s*,\s*(?:\*\s+as\s+[\w$]+|\{[^}]{0,2000}\}))?\s+|\{[^}]{0,2000}\}\s+)from\s+['"](\.\.?\/[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      if (m[1]) specs.add(m[1]);
    }
  }
  return Array.from(specs);
}

function buildImportCandidates(fromRelPath, specifier) {
  const cleanSpec = String(specifier || '').split('?')[0].split('#')[0];
  if (!cleanSpec.startsWith('./') && !cleanSpec.startsWith('../')) return [];
  const baseDir = path.posix.dirname(normalizeRelPath(fromRelPath));
  const joined = path.posix.normalize(path.posix.join(baseDir, cleanSpec));
  const candidates = [joined];
  if (/\.js$/i.test(joined)) {
    const stem = joined.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (/\.jsx$/i.test(joined)) {
    candidates.push(`${joined.slice(0, -4)}.tsx`);
  } else if (/\.mjs$/i.test(joined)) {
    candidates.push(`${joined.slice(0, -4)}.mts`);
  } else if (/\.cjs$/i.test(joined)) {
    candidates.push(`${joined.slice(0, -4)}.cts`);
  } else if (!CODE_EXT_RE.test(joined)) {
    for (const ext of RESOLVE_EXTS) candidates.push(`${joined}${ext}`);
  }
  return candidates;
}

export function detectCrossLaneImports(rootDir, normalizedOwnership, { onlyAgent = null, onlyFiles = null } = {}) {
  if (normalizedOwnership?.mode === 'single' || !normalizedOwnership?.['agent-02']) return [];
  const peerMap = new Map();
  for (const agentId of ['agent-01', 'agent-02']) {
    const map = new Map();
    for (const f of normalizedOwnership?.[agentId]?.editable_files || []) {
      const norm = normalizeRelPath(f);
      map.set(toKey(norm), norm);
    }
    peerMap.set(agentId, map);
  }

  const filterSet = Array.isArray(onlyFiles)
    ? new Set(onlyFiles.map((f) => toKey(normalizeRelPath(f))))
    : null;
  const agents = onlyAgent ? [onlyAgent] : ['agent-01', 'agent-02'];
  const crossLaneImports = [];

  for (const agentId of agents) {
    const peerId = agentId === 'agent-01' ? 'agent-02' : 'agent-01';
    const otherFiles = peerMap.get(peerId);
    const files = (normalizedOwnership?.[agentId]?.editable_files || []).map(normalizeRelPath);

    for (const rel of files) {
      if (filterSet && !filterSet.has(toKey(rel))) continue;
      if (!CODE_EXT_RE.test(rel)) continue;
      const safe = assertSafeChildPath(rootDir, rel, { rejectSymlink: true });
      if (!safe.ok) continue;
      let text = '';
      try {
        const stat = fs.lstatSync(safe.absPath);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        text = fs.readFileSync(safe.absPath, 'utf8');
      } catch {
        continue;
      }
      const specs = scanRelativeImportSpecifiers(text);
      for (const spec of specs) {
        const candidates = buildImportCandidates(rel, spec);
        for (const cand of candidates) {
          const matched = otherFiles.get(toKey(cand));
          if (matched) {
            crossLaneImports.push({
              from_agent: agentId,
              from_file: rel,
              to_agent: peerId,
              to_file: matched,
              specifier: spec,
            });
            break;
          }
        }
      }
    }
  }
  return crossLaneImports;
}

export function runFastSyntaxCheck(rootDir, relFiles = []) {
  const checked = [];
  const errors = [];
  for (const raw of relFiles) {
    const rel = normalizeRelPath(raw);
    if (!rel) continue;
    const safe = assertSafeChildPath(rootDir, rel, { rejectSymlink: true });
    if (!safe.ok) continue;
    try {
      const stat = fs.lstatSync(safe.absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
    } catch {
      continue;
    }
    const abs = safe.absPath;
    if (/\.(?:js|mjs|cjs)$/i.test(rel)) {
      checked.push(rel);
      const res = spawnSync(process.execPath, ['--check', abs], {
        cwd: rootDir,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 10000,
      });
      if (res.status !== 0) {
        const msg = (res.stderr || res.stdout || `node --check exit ${res.status}`).trim().slice(0, 400);
        errors.push({ file: rel, message: msg });
      }
    } else if (/\.json$/i.test(rel)) {
      checked.push(rel);
      try {
        JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
      } catch (err) {
        errors.push({ file: rel, message: err?.message || 'Invalid JSON' });
      }
    } else if (/\.py$/i.test(rel)) {
      const pyBin = resolveSyntaxPython(rootDir);
      if (!pyBin) continue;
      const tmpCfile = path.join(
        os.tmpdir(),
        `duo-pycheck-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.pyc`
      );
      const pyCode = 'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)';
      try {
        const probe = spawnSync(pyBin, ['-B', '-c', pyCode, abs, tmpCfile], {
          cwd: rootDir,
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: 10000,
        });
        if (!probe.error && probe.status !== null) {
          checked.push(rel);
          if (probe.status !== 0) {
            errors.push({
              file: rel,
              message: (probe.stderr || probe.stdout || `py_compile exit ${probe.status}`).trim().slice(0, 400),
            });
          }
        }
      } finally {
        try {
          fs.unlinkSync(tmpCfile);
        } catch {
          // Temp bytecode may not exist on syntax failure
        }
      }
    }
  }
  return { ok: errors.length === 0, checked, errors };
}

function measureFilesWeight(repoCwd, rawFiles = []) {
  const files = Array.isArray(rawFiles) ? rawFiles.map(normalizeRelPath).filter(Boolean) : [];
  let existingLoc = 0;
  let existingBytes = 0;
  for (const rel of files) {
    const safe = assertSafeChildPath(repoCwd, rel, { rejectSymlink: true });
    if (!safe.ok) continue;
    let stat;
    try {
      stat = fs.lstatSync(safe.absPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    existingBytes += stat.size;
    let text = '';
    try {
      text = fs.readFileSync(safe.absPath, 'utf8');
    } catch {
      continue;
    }
    if (text.length > 0) {
      existingLoc += text.split(/\r?\n/).filter((l) => l.length > 0).length;
    }
  }
  const fileCount = files.length;
  return {
    file_count: fileCount,
    existing_loc: existingLoc,
    existing_bytes: existingBytes,
    weight_points: fileCount * 100 + existingLoc,
  };
}

export function evaluateSwarmWorkload(repoCwd, taskDir, normalizedOwnership, options = {}) {
  const maxFilesPerLane = Number.isInteger(options.maxFilesPerLane) && options.maxFilesPerLane > 0
    ? options.maxFilesPerLane
    : DEFAULT_MAX_FILES_PER_LANE;
  const maxLocPerLane = Number.isInteger(options.maxLocPerLane) && options.maxLocPerLane > 0
    ? options.maxLocPerLane
    : DEFAULT_MAX_LOC_PER_LANE;
  const maxHandoffChars = Number.isInteger(options.maxHandoffChars) && options.maxHandoffChars > 0
    ? options.maxHandoffChars
    : DEFAULT_MAX_HANDOFF_CHARS;
  const warnSkewRatio = typeof options.warnSkewRatio === 'number' && options.warnSkewRatio > 0 && options.warnSkewRatio < 1
    ? options.warnSkewRatio
    : DEFAULT_WARN_SKEW_RATIO;
  const blockSkewRatio = typeof options.blockSkewRatio === 'number' && options.blockSkewRatio > 0 && options.blockSkewRatio <= 1
    ? options.blockSkewRatio
    : DEFAULT_BLOCK_SKEW_RATIO;
  const coreWarnRatio = typeof options.coreWarnRatio === 'number' && options.coreWarnRatio > 0 && options.coreWarnRatio < 1
    ? options.coreWarnRatio
    : DEFAULT_CORE_WARN_RATIO;
  const coreMaxRatio = typeof options.coreMaxRatio === 'number' && options.coreMaxRatio > 0 && options.coreMaxRatio <= 1
    ? options.coreMaxRatio
    : DEFAULT_CORE_MAX_RATIO;
  const coreMinLaneRatio = typeof options.coreMinLaneRatio === 'number' && options.coreMinLaneRatio > 0 && options.coreMinLaneRatio < 0.5
    ? options.coreMinLaneRatio
    : DEFAULT_CORE_MIN_LANE_RATIO;
  const allowImbalanced = Boolean(options.allowImbalanced);

  const isSingle = normalizedOwnership?.mode === 'single' || !normalizedOwnership?.['agent-02'];
  const isCoreFirst = !isSingle && normalizedOwnership?.execution_profile === 'core-first';
  const executionProfile = isCoreFirst ? 'core-first' : 'full-swarm';
  const activeLanes = isSingle ? ['agent-01'] : ['agent-01', 'agent-02'];
  const lanes = {};
  const crossLaneImports = isSingle ? [] : detectCrossLaneImports(repoCwd, normalizedOwnership);

  for (const agentId of activeLanes) {
    const metrics = measureFilesWeight(repoCwd, normalizedOwnership?.[agentId]?.editable_files || []);
    const handoffPath = taskDir ? path.join(taskDir, agentId, 'handoff.md') : null;
    let handoffChars = 0;
    if (handoffPath) {
      try {
        const hStat = fs.lstatSync(handoffPath);
        if (!hStat.isSymbolicLink() && hStat.isFile()) {
          handoffChars = fs.readFileSync(handoffPath, 'utf8').length;
        }
      } catch {
        handoffChars = 0;
      }
    }
    lanes[agentId] = {
      ...metrics,
      handoff_chars: handoffChars,
      share_pct: 50,
    };
  }

  const a1 = lanes['agent-01'];
  const a2 = lanes['agent-02'] || { file_count: 0, existing_loc: 0, existing_bytes: 0, handoff_chars: 0, weight_points: 0, share_pct: 0 };
  const laneTotalWeight = a1.weight_points + a2.weight_points;
  const coreMetrics = isCoreFirst ? measureFilesWeight(repoCwd, normalizedOwnership?.phase1b_core_files || []) : null;
  const totalWeight = isCoreFirst ? (coreMetrics.weight_points + laneTotalWeight) : laneTotalWeight;
  let coreInfo = null;
  if (isSingle) {
    a1.share_pct = 100;
  } else if (isCoreFirst && totalWeight > 0) {
    const corePct = Math.round((coreMetrics.weight_points / totalWeight) * 100);
    const a1Pct = Math.min(100 - corePct, Math.round((a1.weight_points / totalWeight) * 100));
    const a2Pct = Math.max(0, 100 - corePct - a1Pct);
    a1.share_pct = a1Pct;
    a2.share_pct = a2Pct;
    coreInfo = { ...coreMetrics, share_pct: corePct };
  } else if (laneTotalWeight > 0) {
    a1.share_pct = Math.round((a1.weight_points / laneTotalWeight) * 100);
    a2.share_pct = 100 - a1.share_pct;
  }

  const maxFiles = Math.max(a1.file_count, a2.file_count);
  const maxLoc = Math.max(a1.existing_loc, a2.existing_loc);
  const hasFreePrimary = activeLanes.some((aid) => /(?:^|\/)(?:.*-free|big-pickle)$/i.test(String(normalizedOwnership?.[aid]?.primary_model || '')));
  const hasGreenfieldStub = activeLanes.some((aid) => {
    const lane = lanes[aid];
    return lane && lane.file_count > 0 && lane.existing_loc < lane.file_count * 100;
  });
  const recommendedTimeoutSec = (hasFreePrimary || hasGreenfieldStub || maxFiles >= 4 || maxLoc > 1000)
    ? 360
    : 300;

  const warnings = [];
  const overloadErrors = [];
  const skewErrors = [];
  const crossLaneErrors = [];
  let coreTakeoverBlocked = false;

  for (const [agentId, lane] of Object.entries(lanes)) {
    if (lane.file_count > maxFilesPerLane) {
      overloadErrors.push(`${agentId} owns ${lane.file_count} files (limit ${maxFilesPerLane})`);
    }
    if (lane.existing_loc > maxLocPerLane) {
      overloadErrors.push(`${agentId} owns ${lane.existing_loc} existing LOC (limit ${maxLocPerLane})`);
    }
    if (lane.handoff_chars > maxHandoffChars * 2) {
      overloadErrors.push(`${agentId} handoff.md is ${lane.handoff_chars} chars (hard limit ${maxHandoffChars * 2})`);
    } else if (lane.handoff_chars > maxHandoffChars) {
      warnings.push(`${agentId} handoff.md is ${lane.handoff_chars} chars (recommended <= ${maxHandoffChars})`);
    }
  }

  if (isCoreFirst && totalWeight > 0 && coreInfo) {
    const coreRatio = coreInfo.weight_points / totalWeight;
    if (coreRatio > coreMaxRatio) {
      coreTakeoverBlocked = true;
      overloadErrors.push(`Core-First silent-takeover guard: phase1b_core is ${coreInfo.share_pct}% by weight (max ${Math.round(coreMaxRatio * 100)}%, target ~${Math.round(DEFAULT_CORE_TARGET_RATIO * 100)}%)`);
    } else if (coreRatio > coreWarnRatio) {
      warnings.push(`phase1b_core is ${coreInfo.share_pct}% by weight (target ~${Math.round(DEFAULT_CORE_TARGET_RATIO * 100)}%, warn > ${Math.round(coreWarnRatio * 100)}%, max ${Math.round(coreMaxRatio * 100)}%)`);
    }
    for (const [agentId, lane] of Object.entries(lanes)) {
      const laneRatio = lane.weight_points / totalWeight;
      if (laneRatio < coreMinLaneRatio) {
        skewErrors.push(`Core-First lane share too low: ${agentId} is ${lane.share_pct}% by weight (min ${Math.round(coreMinLaneRatio * 100)}%, target ~25%)`);
      }
    }
  }

  const totalFiles = a1.file_count + a2.file_count;
  const totalLoc = a1.existing_loc + a2.existing_loc;
  const maxLaneShare = laneTotalWeight > 0 ? Math.max(a1.weight_points, a2.weight_points) / laneTotalWeight : 0.5;
  const a1LanePct = laneTotalWeight > 0 ? Math.round((a1.weight_points / laneTotalWeight) * 100) : 50;
  const a2LanePct = 100 - a1LanePct;
  if (!isSingle && laneTotalWeight > 0 && (totalFiles >= 4 || totalLoc >= 400) && maxLaneShare > blockSkewRatio) {
    skewErrors.push(`Workload skew too high (${a1LanePct}% vs ${a2LanePct}% among OpenCode lanes, limit ${Math.round(blockSkewRatio * 100)}%)`);
  } else if (!isSingle && laneTotalWeight > 0 && (totalFiles >= 3 || totalLoc >= 100) && maxLaneShare > warnSkewRatio) {
    warnings.push(`Workload slightly skewed (${a1LanePct}% vs ${a2LanePct}% among OpenCode lanes, recommended <= ${Math.round(warnSkewRatio * 100)}%)`);
  }

  for (const imp of crossLaneImports) {
    crossLaneErrors.push(`Direct cross-lane import: ${imp.from_file} (${imp.from_agent}) imports ${imp.to_file} (${imp.to_agent}) without a frozen contract`);
  }

  const waivableErrors = [...overloadErrors, ...skewErrors];
  const errors = [...waivableErrors, ...crossLaneErrors];
  // allowImbalanced only waives workload skew/overload/core-ratio; cross-lane imports are never waivable.
  const blocked = crossLaneErrors.length > 0 || (waivableErrors.length > 0 && !allowImbalanced);
  const overridden = !blocked && waivableErrors.length > 0 && allowImbalanced;

  let status = 'BALANCED';
  if (errors.length === 0) {
    status = warnings.length > 0 ? 'WARN' : 'BALANCED';
  } else if (crossLaneErrors.length > 0) {
    status = 'CROSS_LANE_IMPORT';
  } else if (allowImbalanced) {
    status = 'OVERRIDDEN';
  } else if (coreTakeoverBlocked) {
    status = 'CORE_TAKEOVER_BLOCKED';
  } else if (overloadErrors.length > 0) {
    status = 'WORKLOAD_OVERLOAD';
  } else {
    status = 'WORKLOAD_IMBALANCED';
  }

  return {
    ok: !blocked,
    blocked,
    overridden,
    status,
    execution_profile: executionProfile,
    limits: {
      max_files_per_lane: maxFilesPerLane,
      max_loc_per_lane: maxLocPerLane,
      max_handoff_chars: maxHandoffChars,
      warn_skew_ratio: warnSkewRatio,
      block_skew_ratio: blockSkewRatio,
      ...(isCoreFirst ? {
        core_target_ratio: DEFAULT_CORE_TARGET_RATIO,
        core_warn_ratio: coreWarnRatio,
        core_max_ratio: coreMaxRatio,
        core_min_lane_ratio: coreMinLaneRatio,
      } : {}),
    },
    recommended_timeout_sec: recommendedTimeoutSec,
    ...(coreInfo ? { phase1b_core: coreInfo } : {}),
    lanes,
    cross_lane_imports: crossLaneImports,
    warnings,
    errors,
  };
}

function estimateFileWeight(repoCwd, relPath) {
  if (!repoCwd) return 100;
  try {
    const safe = assertSafeChildPath(repoCwd, relPath, { rejectSymlink: true });
    if (!safe.ok) return 100;
    const stat = fs.lstatSync(safe.absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return 100;
    const raw = fs.readFileSync(safe.absPath, 'utf8');
    const lines = raw.length === 0 ? 0 : raw.split(/\r?\n/).filter((l) => l.length > 0).length;
    return 100 + lines;
  } catch {
    return 100;
  }
}

const BATCH_TEST_RE = /(?:^|\/)tests?\/|(?:\.(?:test|spec)\.[^/]+$|_test\.py$|test_[^/]+\.py$)/i;
const BATCH_DOC_RE = /(?:^|\/)(?:docs|references)\/|\.md$/i;

export function classifyBatchTier(relPath) {
  const norm = normalizeRelPath(relPath);
  if (BATCH_TEST_RE.test(norm)) return 3;
  if (BATCH_DOC_RE.test(norm)) return 2;
  return 1;
}

function lptBalanceItems(items, bucketCount) {
  const k = Math.max(1, Math.min(items.length, bucketCount));
  const sorted = [...items].sort((a, b) => (b.weight - a.weight) || (a.origIdx - b.origIdx));
  const buckets = Array.from({ length: k }, () => ({ items: [], weight: 0 }));
  for (const item of sorted) {
    let bestIdx = 0;
    for (let i = 1; i < buckets.length; i += 1) {
      if (
        buckets[i].weight < buckets[bestIdx].weight ||
        (buckets[i].weight === buckets[bestIdx].weight && buckets[i].items.length < buckets[bestIdx].items.length)
      ) {
        bestIdx = i;
      }
    }
    buckets[bestIdx].items.push(item);
    buckets[bestIdx].weight += item.weight;
  }
  return buckets
    .filter((b) => b.items.length > 0)
    .map((bucket) => {
      bucket.items.sort((a, b) => a.origIdx - b.origIdx);
      return bucket;
    });
}

/**
 * Dynamically partitions a lane's editable_files into phase-ordered, balanced sub-batches.
 * Tier 1 (impl/config/notebooks) -> Tier 2 (docs/rules) -> Tier 3 (tests) so tests never run ahead of impl.
 * Sub-batches run sequentially inside the SAME iteration (NOT rework, NOT replan, NOT extra iteration).
 */
export function buildBalancedBatches(
  editableFiles = [],
  {
    repoCwd = null,
    batchMode = 'auto',
    targetBatches = null,
    maxFilesPerBatch = null,
    explicitBatches = null,
  } = {}
) {
  const files = Array.isArray(editableFiles) ? editableFiles.map(normalizeRelPath).filter(Boolean) : [];
  if (files.length === 0) {
    return { source: 'empty', mode: batchMode, batches: [] };
  }

  // 1. Explicit semantic batches from ownership.json always take precedence.
  if (Array.isArray(explicitBatches) && explicitBatches.length > 0) {
    const mapped = explicitBatches.map((b, idx) => ({
      id: b.id || `batch-${String(idx + 1).padStart(2, '0')}`,
      index: idx + 1,
      label: b.label || `Batch ${idx + 1}/${explicitBatches.length}`,
      editable_files: b.editable_files.map(normalizeRelPath),
      weight_points: b.editable_files.reduce((sum, f) => sum + estimateFileWeight(repoCwd, f), 0),
      self_test_cmd: b.self_test_cmd || null,
    }));
    return { source: 'explicit', mode: 'explicit', batches: mapped };
  }

  // 2. Single batch when disabled or only 1 file.
  const mode = String(batchMode || 'auto').toLowerCase();
  if (mode === 'off' || files.length <= 1) {
    return {
      source: 'single',
      mode: mode === 'off' ? 'off' : mode,
      batches: [{
        id: 'batch-01',
        index: 1,
        label: 'Batch 1/1',
        editable_files: files,
        weight_points: files.reduce((sum, f) => sum + estimateFileWeight(repoCwd, f), 0),
        self_test_cmd: null,
      }],
    };
  }

  // 3. Dynamic balanced batch count k (scales cleanly for any file count N).
  let k;
  if (Number.isInteger(targetBatches) && targetBatches >= 1) {
    k = Math.min(files.length, targetBatches);
  } else if (Number.isInteger(maxFilesPerBatch) && maxFilesPerBatch >= 1) {
    k = Math.ceil(files.length / maxFilesPerBatch);
  } else if (mode === 'halves') {
    k = Math.min(files.length, 2);
  } else {
    // 'auto': split 2..6 files into 2 balanced halves; 7+ files into ceil(n/3) balanced chunks.
    k = files.length <= 6 ? 2 : Math.ceil(files.length / 3);
  }
  k = Math.max(1, Math.min(files.length, k));

  if (k === 1) {
    return {
      source: 'single',
      mode,
      batches: [{
        id: 'batch-01',
        index: 1,
        label: 'Batch 1/1',
        editable_files: files,
        weight_points: files.reduce((sum, f) => sum + estimateFileWeight(repoCwd, f), 0),
        self_test_cmd: null,
      }],
    };
  }

  // 4. Phase-ordered LPT balancing: Tier 1 (impl/config) -> Tier 2 (docs/rules) -> Tier 3 (tests).
  const weighted = files.map((file, origIdx) => ({
    file,
    origIdx,
    tier: classifyBatchTier(file),
    weight: estimateFileWeight(repoCwd, file),
  }));

  let tierGroups = [1, 2, 3]
    .map((tier) => ({ tier, items: weighted.filter((w) => w.tier === tier) }))
    .filter((g) => g.items.length > 0);

  // If 3 tiers exist but k == 2, merge Tier 2 (docs) with Tier 1 (impl) so Tier 3 (tests) always runs last.
  if (tierGroups.length > k && tierGroups.length === 3) {
    tierGroups = [
      { tier: 1, items: [...tierGroups[0].items, ...tierGroups[1].items] },
      tierGroups[2],
    ];
  }

  let nonEmpty;
  if (tierGroups.length <= 1) {
    nonEmpty = lptBalanceItems(weighted, k);
  } else {
    // Allocate >= 1 bucket per tier, then distribute remaining buckets to highest weight-per-bucket tier.
    const counts = tierGroups.map(() => 1);
    let remaining = k - tierGroups.length;
    while (remaining > 0) {
      let bestIdx = -1;
      let bestScore = -1;
      for (let i = 0; i < tierGroups.length; i += 1) {
        if (counts[i] >= tierGroups[i].items.length) continue;
        const totalTierW = tierGroups[i].items.reduce((s, x) => s + x.weight, 0);
        const score = totalTierW / counts[i];
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      counts[bestIdx] += 1;
      remaining -= 1;
    }
    nonEmpty = [];
    for (let i = 0; i < tierGroups.length; i += 1) {
      nonEmpty.push(...lptBalanceItems(tierGroups[i].items, counts[i]));
    }
  }

  const batches = nonEmpty.map((bucket, idx) => ({
    id: `batch-${String(idx + 1).padStart(2, '0')}`,
    index: idx + 1,
    label: `Batch ${idx + 1}/${nonEmpty.length}`,
    editable_files: bucket.items.map((x) => x.file),
    weight_points: bucket.weight,
    self_test_cmd: null,
  }));

  return { source: 'auto_balanced', mode, batches };
}
