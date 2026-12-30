/**
 * duo-reader.mjs — Strictly read-only parser and snapshot builder for `.duo-loop/` (v3.6.0).
 * Never writes to user repositories, never acquires `.lock`, and only allows hardened read-only git subcommands.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { redactSecrets } from '../../skills/opencode-duo/scripts/failover_controller.mjs';

const ALLOWED_GIT_SUBCOMMANDS = new Set(['rev-parse', 'diff', 'ls-files', 'status']);
const SAFE_GIT_PREFIX = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.pager=cat',
  '-c', 'diff.external=',
  '-c', 'core.quotepath=false',
];
const DEFAULT_TAIL_BYTES = 24576;
const EXEC_REPORT_LAST_TEXT_LIMIT = 4000;
const EXEC_REPORT_MAX_ERRORS = 10;
const MAX_DIFF_FILES = 150;
const IS_CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

function foldPath(p) {
  return IS_CASE_INSENSITIVE ? String(p).toLowerCase() : String(p);
}

function isStrictChildRel(rel) {
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function isValidTaskId(taskId) {
  return (
    typeof taskId === 'string' &&
    taskId.length >= 1 &&
    taskId.length <= 128 &&
    /^[A-Za-z0-9._-]+$/.test(taskId) &&
    taskId !== '.' &&
    taskId !== '..' &&
    !taskId.startsWith('.') &&
    !taskId.endsWith('.') &&
    !taskId.includes('..')
  );
}

export function isValidGitRef(ref) {
  return typeof ref === 'string' && (/^[0-9a-f]{7,40}$/i.test(ref) || ref === 'HEAD');
}

export function normalizeRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').trim();
}

export function isDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || dirPath.includes('\0')) return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function isPathInsideDir(rootDir, targetDir, { allowEqual = true } = {}) {
  if (!rootDir || !targetDir || typeof rootDir !== 'string' || typeof targetDir !== 'string') return false;
  if (rootDir.includes('\0') || targetDir.includes('\0')) return false;
  let rootReal;
  let targetReal;
  try {
    rootReal = fs.realpathSync(path.resolve(rootDir));
    targetReal = fs.realpathSync(path.resolve(targetDir));
  } catch {
    return false;
  }
  const rel = path.relative(foldPath(rootReal), foldPath(targetReal));
  if (rel === '') return allowEqual;
  return isStrictChildRel(rel);
}

export function resolveConfinedFileUri(rootDir, relPath) {
  if (!rootDir || !relPath || typeof rootDir !== 'string' || typeof relPath !== 'string') {
    return { file_uri: null, file_exists: false };
  }
  if (rootDir.includes('\0') || relPath.includes('\0')) {
    return { file_uri: null, file_exists: false };
  }
  const rootResolved = path.resolve(rootDir);
  const absPath = path.resolve(rootResolved, relPath);
  const lexicalRel = path.relative(foldPath(rootResolved), foldPath(absPath));
  if (!isStrictChildRel(lexicalRel)) {
    return { file_uri: null, file_exists: false };
  }

  let rootReal;
  try {
    rootReal = fs.realpathSync(rootResolved);
  } catch {
    return { file_uri: null, file_exists: false };
  }

  // Walk every segment below rootResolved rejecting symlinks/junctions (including dangling leaf).
  const relSegments = path.relative(rootResolved, absPath).split(path.sep).filter(Boolean);
  let cursor = rootResolved;
  let exists = true;
  for (const seg of relSegments) {
    cursor = path.join(cursor, seg);
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        return { file_uri: null, file_exists: false };
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        exists = false;
        break;
      }
      return { file_uri: null, file_exists: false };
    }
  }

  if (exists) {
    try {
      const targetReal = fs.realpathSync(absPath);
      const realRel = path.relative(foldPath(rootReal), foldPath(targetReal));
      if (!isStrictChildRel(realRel)) {
        return { file_uri: null, file_exists: false };
      }
    } catch {
      return { file_uri: null, file_exists: false };
    }
  }

  return { file_uri: pathToFileURL(absPath).href, file_exists: exists };
}

export function hasDuoLoop(dirPath) {
  if (!isDirectory(dirPath)) return false;
  return isDirectory(path.join(dirPath, '.duo-loop'));
}

export function safeReadJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function pushWarning(warnings, code, scope, message, severity = 'warn') {
  if (!Array.isArray(warnings)) return;
  warnings.push({
    code: String(code || 'WARNING'),
    scope: String(scope || 'monitor'),
    message: redactSecrets(String(message || '')),
    severity: severity === 'error' ? 'error' : 'warn',
  });
}

function safeReadJsonWithWarning(filePath, warnings, scope) {
  let exists = false;
  try {
    const st = fs.lstatSync(filePath);
    exists = !st.isSymbolicLink() && st.isFile();
    if (!exists) return { ok: false, exists: false, data: null };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, exists: false, data: null };
    pushWarning(warnings, 'UNREADABLE_FILE', scope, `Could not stat ${path.basename(filePath)}: ${err?.message || err}`, 'error');
    return { ok: false, exists: false, data: null };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return { ok: true, exists: true, data: JSON.parse(raw) };
  } catch (err) {
    pushWarning(warnings, 'CORRUPT_JSON', scope, `${path.basename(filePath)} is corrupt or unreadable: ${err?.message || err}`, 'error');
    return { ok: false, exists: true, data: null };
  }
}

export function safeReadText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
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

export function readLockStatus(dirPath, lockFileName = '.lock') {
  const lockPath = path.join(dirPath, lockFileName);
  if (!fs.existsSync(lockPath)) {
    return { exists: false, active: false, stale: false, pid: null, owner: null, started_at: null, elapsed_sec: 0 };
  }
  const data = safeReadJson(lockPath);
  const pid = data?.pid ? Number(data.pid) : null;
  const active = Boolean(pid && isPidAlive(pid));
  const startedAt = typeof data?.started_at === 'string' ? data.started_at : null;
  let elapsedSec = 0;
  if (startedAt) {
    const ms = Date.now() - Date.parse(startedAt);
    if (Number.isFinite(ms) && ms > 0) elapsedSec = Math.floor(ms / 1000);
  }
  return {
    exists: true,
    active,
    stale: !active,
    pid: Number.isInteger(pid) ? pid : null,
    owner: typeof data?.owner === 'string' ? data.owner : null,
    started_at: startedAt,
    elapsed_sec: elapsedSec,
  };
}

export function runGitReadOnly(cwd, args, { trim = true } = {}) {
  if (!Array.isArray(args) || args.length === 0) {
    return { ok: false, stdout: '', stderr: 'No git arguments provided' };
  }
  const subcommand = args[0];
  if (!ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    return { ok: false, stdout: '', stderr: `Disallowed git subcommand: ${subcommand}` };
  }
  try {
    const res = spawnSync('git', [...SAFE_GIT_PREFIX, ...args], {
      cwd,
      encoding: 'utf8',
      shell: false,
      timeout: 5000,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    const rawOut = res.stdout || '';
    const rawErr = res.stderr || '';
    return {
      ok: res.status === 0,
      stdout: trim ? rawOut.trim() : rawOut,
      stderr: rawErr.trim(),
    };
  } catch (err) {
    return { ok: false, stdout: '', stderr: err?.message || 'git failed' };
  }
}

export function readBoundedTail(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { exists: false, content: '', size_bytes: 0, truncated: false };
    }
    const size = stat.size;
    if (size === 0) {
      return { exists: true, content: '', size_bytes: 0, truncated: false };
    }
    if (size <= maxBytes) {
      const content = redactSecrets(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
      return { exists: true, content, size_bytes: size, truncated: false };
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const start = Math.max(0, size - maxBytes);
      const length = size - start;
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, start);
      // Skip UTF-8 continuation bytes (10xxxxxx) at the slice start so multibyte chars stay valid.
      let offset = 0;
      while (offset < buf.length && offset < 3 && (buf[offset] & 0xc0) === 0x80) {
        offset += 1;
      }
      let text = buf.subarray(offset).toString('utf8');
      const nlIdx = text.indexOf('\n');
      if (nlIdx !== -1 && nlIdx < 256) {
        text = text.slice(nlIdx + 1);
      }
      return { exists: true, content: redactSecrets(text), size_bytes: size, truncated: true };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { exists: false, content: '', size_bytes: 0, truncated: false };
  }
}

function readFirstExistingTail(candidates, maxBytes = DEFAULT_TAIL_BYTES) {
  for (const p of candidates) {
    const slice = readBoundedTail(p, maxBytes);
    if (slice.exists) return slice;
  }
  return { exists: false, content: '', size_bytes: 0, truncated: false };
}

function aggregateLabeledSlices(entries) {
  const present = entries.filter((e) => e.slice?.exists);
  if (present.length === 0) {
    return { exists: false, content: '', size_bytes: 0, truncated: false };
  }
  if (present.length === 1) return present[0].slice;
  const content = present
    .map((e) => `=== ${e.label} ===\n${e.slice.content || '(empty)'}`)
    .join('\n\n');
  return {
    exists: true,
    content: redactSecrets(content),
    size_bytes: present.reduce((acc, e) => acc + (e.slice.size_bytes || 0), 0),
    truncated: present.some((e) => e.slice.truncated),
  };
}

export function listTasks(cwd) {
  const duoDir = path.join(cwd, '.duo-loop');
  if (!isDirectory(duoDir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(duoDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const tasks = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidTaskId(entry.name)) continue;
    const taskDir = path.join(duoDir, entry.name);
    const stateFile = path.join(taskDir, 'state.json');
    if (!fs.existsSync(stateFile)) continue;
    const state = safeReadJson(stateFile);
    if (!state || typeof state !== 'object') continue;
    const lock = readLockStatus(taskDir);
    tasks.push({
      task_id: entry.name,
      status: String(state.status || 'UNKNOWN'),
      iteration: Number(state.iteration || 0),
      rework_count: Number(state.rework_count || 0),
      max_rework: Number.isFinite(Number(state.max_rework)) && Number(state.max_rework) > 0 ? Number(state.max_rework) : null,
      model: state.model || null,
      branch: state.branch || null,
      open_findings_count: Array.isArray(state.open_findings) ? state.open_findings.length : 0,
      lock_active: lock.active,
      lock_owner: lock.owner,
      updated_at: typeof state.updated_at === 'string' ? state.updated_at : null,
    });
  }

  tasks.sort((a, b) => {
    if (a.lock_active !== b.lock_active) return a.lock_active ? -1 : 1;
    const ta = a.updated_at ? Date.parse(a.updated_at) : 0;
    const tb = b.updated_at ? Date.parse(b.updated_at) : 0;
    if (tb !== ta) return tb - ta;
    return a.task_id.localeCompare(b.task_id);
  });

  return tasks;
}

function extractMarkdownSection(lines, headingRegex) {
  let start = -1;
  let level = 0;
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*```/.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = lines[i].match(/^(#{1,6})\s+(.+?)\s*$/);
    if (match && headingRegex.test(match[2])) {
      start = i + 1;
      level = match[1].length;
      break;
    }
  }
  if (start === -1) return [];
  const body = [];
  inFence = false;
  for (let i = start; i < lines.length; i += 1) {
    if (/^\s*```/.test(lines[i])) {
      inFence = !inFence;
      body.push(lines[i]);
      continue;
    }
    if (!inFence) {
      const match = lines[i].match(/^(#{1,6})\s+/);
      if (match && match[1].length <= level) break;
    }
    body.push(lines[i]);
  }
  return body;
}

function extractBulletItems(sectionLines) {
  const items = [];
  for (const raw of sectionLines) {
    const m = raw.match(/^\s*[-*]\s+(.*)$/);
    if (!m) continue;
    const cleaned = m[1].trim().replace(/^`|`$/g, '').trim();
    if (cleaned) items.push(cleaned);
  }
  return items;
}

export function parseSpecMarkdown(raw) {
  if (!raw || typeof raw !== 'string') {
    return {
      exists: false,
      objective: '',
      frozen_files: [],
      editable_files: [],
      acceptance_criteria: [],
      verification_commands: [],
    };
  }
  const lines = raw.split(/\r?\n/);

  const objectiveLines = extractMarkdownSection(lines, /^objective\b/i)
    .map((l) => l.trim())
    .filter(Boolean);

  const frozenLines = extractMarkdownSection(lines, /^frozen\s+files\b/i);
  const editableLines = extractMarkdownSection(lines, /^editable\s+files\b/i);
  const acLines = extractMarkdownSection(lines, /^acceptance\s+criteria\b/i);
  const verifyLines = extractMarkdownSection(lines, /^verification\s+commands\b/i);

  // M-09/M-10: Parse checkboxes, plain bullets, numbered items, and Markdown tables;
  // pre-scan explicit AC-\d+ IDs so auto-assigned IDs never collide.
  const rawAcEntries = [];
  const usedIds = new Set();
  let inFence = false;
  let inTableBody = false;
  for (const line of acLines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('|')) {
      if (isTableSeparatorRow(trimmed)) {
        inTableBody = true;
        continue;
      }
      if (!inTableBody) continue;
      const cells = splitMarkdownTableRow(trimmed);
      if (cells.length >= 2) {
        const c0 = cells[0].replace(/\*|`/g, '').trim();
        const idHit = c0.match(/^(AC-\d+)$/i);
        const textRaw = (idHit ? cells[1] : cells.join(' — ')).trim();
        if (!textRaw) continue;
        const checked = /^\[x\]$/i.test(cells[2] || '') || /^pass$/i.test((cells[1] || '').replace(/\*|`/g, '').trim());
        if (idHit) {
          const explicitId = idHit[1].toUpperCase();
          usedIds.add(explicitId);
          rawAcEntries.push({ explicitId, checked, text: textRaw });
        } else {
          rawAcEntries.push({ explicitId: null, checked, text: textRaw });
        }
      }
      continue;
    }
    inTableBody = false;

    const m =
      line.match(/^\s*(?:[-*]|\d+[.)])\s+\[([ xX])\]\s*(.*)$/) ||
      line.match(/^\s*(?:[-*]|\d+[.)])\s+(.*)$/);
    if (!m) continue;
    const hasCheckbox = m.length === 3;
    const checked = hasCheckbox ? m[1].toLowerCase() === 'x' : false;
    const textRaw = (hasCheckbox ? m[2] : m[1]).trim();
    if (!textRaw) continue;
    const idMatch =
      textRaw.match(/^\*\*(AC-\d+):?\*\*:?\s*(.*)$/i) ||
      textRaw.match(/^`(AC-\d+)`[:\s—–-]+(.*)$/i) ||
      textRaw.match(/^(AC-\d+)\s*[:—–-]\s*(.*)$/i) ||
      textRaw.match(/^(AC-\d+)\s+(.*)$/i);
    if (idMatch) {
      const explicitId = idMatch[1].toUpperCase();
      usedIds.add(explicitId);
      rawAcEntries.push({ explicitId, checked, text: idMatch[2].trim() || textRaw });
    } else {
      rawAcEntries.push({ explicitId: null, checked, text: textRaw });
    }
  }

  let autoIdx = 1;
  const acceptanceCriteria = rawAcEntries.map((entry) => {
    let id = entry.explicitId;
    if (!id) {
      while (usedIds.has(`AC-${autoIdx}`)) autoIdx += 1;
      id = `AC-${autoIdx}`;
      usedIds.add(id);
      autoIdx += 1;
    }
    return {
      id,
      checked: entry.checked,
      text: redactSecrets(entry.text),
    };
  });

  return {
    exists: true,
    objective: redactSecrets(objectiveLines.join('\n')),
    frozen_files: extractBulletItems(frozenLines).map(normalizeRelPath).filter(Boolean),
    editable_files: extractBulletItems(editableLines).map(normalizeRelPath).filter(Boolean),
    acceptance_criteria: acceptanceCriteria,
    verification_commands: extractBulletItems(verifyLines).map((c) => redactSecrets(c)),
  };
}

function splitMarkdownTableRow(row) {
  let trimmed = row.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '`') {
      inCode = !inCode;
      current += ch;
    } else if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparatorRow(row) {
  const cells = splitMarkdownTableRow(row);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseLocation(locRaw) {
  const cleaned = String(locRaw || '').replace(/`/g, '').trim();
  if (!cleaned) return { location: '', file_path: null, line: null };
  // Handle Windows paths like C:/foo/bar.ts:42 or relative src/foo.ts:42:10
  const m = cleaned.match(/^(.+?):(\d+)(?::\d+)?$/);
  if (m) {
    const fp = normalizeRelPath(m[1]);
    const ln = Number(m[2]);
    return {
      location: redactSecrets(cleaned),
      file_path: fp || null,
      line: Number.isInteger(ln) && ln > 0 ? ln : null,
    };
  }
  return {
    location: redactSecrets(cleaned),
    file_path: normalizeRelPath(cleaned) || null,
    line: null,
  };
}

function extractMetaField(lines, labelRegex) {
  for (const line of lines) {
    const m = line.match(new RegExp(`^\\s*[-*]\\s+\\*\\*${labelRegex}:\\*\\*\\s*(.+)$`, 'i'));
    if (m) {
      return redactSecrets(m[1].trim().replace(/^`|`$/g, '').trim());
    }
  }
  return null;
}

function mapFindingsColumns(headerCells) {
  const map = {};
  headerCells.forEach((raw, idx) => {
    const norm = raw.toLowerCase().replace(/[`*]/g, '').trim();
    if (/^id\b/.test(norm)) map.id = idx;
    else if (/^severity\b|^severitas\b/.test(norm)) map.severity = idx;
    else if (/^status\b/.test(norm)) map.status = idx;
    else if (/^lane\b|^agent\b/.test(norm)) map.lane = idx;
    else if (/^lokasi\b|^location\b|^file\b/.test(norm)) map.location = idx;
    else if (/^deskripsi\b|^description\b|^summary\b/.test(norm)) map.description = idx;
    else if (/^bukti\b|^evidence\b|^repro/.test(norm)) map.evidence = idx;
  });
  return map;
}

export function parseEvalMarkdown(raw) {
  if (!raw || typeof raw !== 'string') {
    return {
      exists: false,
      diff_basis: null,
      verify_cmd: null,
      test_log: null,
      reviewer: null,
      decision_maker: null,
      decision: null,
      ac_status: [],
      ac_parse_warning: null,
      findings: [],
    };
  }
  const lines = raw.split(/\r?\n/);

  // Accept canonical `## Acceptance Criteria Status` heading or bare `## Acceptance Criteria` section.
  let acLines = extractMarkdownSection(lines, /^acceptance\s+criteria\s+status\b/i);
  const hadExplicitStatusHeading = acLines.length > 0;
  if (acLines.length === 0) {
    acLines = extractMarkdownSection(lines, /^acceptance\s+criteria\b/i);
  }
  const acStatus = [];
  let inAcBody = false;
  let inFence = false;
  let hasNonEmptyAcContent = false;
  for (const line of acLines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (!trimmed || /^<!--.*-->$/.test(trimmed)) continue;
    hasNonEmptyAcContent = true;
    if (!trimmed.startsWith('|')) continue;
    if (isTableSeparatorRow(trimmed)) {
      inAcBody = true;
      continue;
    }
    if (!inAcBody) continue;
    const cells = splitMarkdownTableRow(trimmed);
    if (cells.length >= 2) {
      acStatus.push({
        ac: cells[0].replace(/\*|`/g, '').trim().toUpperCase(),
        status: cells[1].replace(/\*|`/g, '').trim().toUpperCase(),
        evidence: redactSecrets((cells[2] || '').trim()),
      });
    }
  }

  // Fallback: bullet / numbered AC status lines like `- AC-1: PASS — evidence`
  if (acStatus.length === 0 && hasNonEmptyAcContent) {
    inFence = false;
    for (const line of acLines) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const bm = line.match(/^\s*(?:[-*]|\d+[.)])\s*(?:\*\*)?`?(AC-\d+)`?(?:\*\*)?\s*[:—–-]\s*(?:\*\*)?`?(PASS|FAIL|PARTIAL|PENDING|SKIPPED|BLOCKED|N\/A)`?(?:\*\*)?(?:\s*(?:[:—–-]|\|)\s*(.*))?$/i);
      if (bm) {
        acStatus.push({
          ac: bm[1].toUpperCase(),
          status: bm[2].toUpperCase(),
          evidence: redactSecrets((bm[3] || '').trim()),
        });
      }
    }
  }

  // M-11: Warn when an AC section has content but yields 0 recognized status rows
  const acParseWarning = (acStatus.length === 0 && hasNonEmptyAcContent && (hadExplicitStatusHeading || acLines.some((l) => l.trim().startsWith('|'))))
    ? 'Unrecognized AC format in eval.md'
    : (acStatus.length === 0 && hasNonEmptyAcContent && !hadExplicitStatusHeading && acLines.some((l) => /\bAC-\d+\b/i.test(l) && !/^\s*[-*]\s*\[[ xX]\]/.test(l))
      ? 'Unrecognized AC format in eval.md'
      : null);

  // Header-based parsing supports both 6-column eval.md and 7-column findings.md (with Lane).
  const findingLines = extractMarkdownSection(lines, /^findings\b/i);
  const findings = [];
  let inFindingBody = false;
  let lastHeaderCells = null;
  let colMap = {};
  inFence = false;
  for (const line of findingLines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line.trim().startsWith('|')) continue;
    if (isTableSeparatorRow(line)) {
      inFindingBody = true;
      colMap = lastHeaderCells ? mapFindingsColumns(lastHeaderCells) : {};
      continue;
    }
    const cells = splitMarkdownTableRow(line);
    if (!inFindingBody) {
      lastHeaderCells = cells;
      continue;
    }
    if (cells.length < 4) continue;
    const hasMapped = colMap.id !== undefined && colMap.location !== undefined;
    const isSevenCol = !hasMapped && cells.length >= 7;
    const idIdx = colMap.id ?? 0;
    const sevIdx = colMap.severity ?? 1;
    const stIdx = colMap.status ?? 2;
    const laneIdx = colMap.lane ?? (isSevenCol ? 3 : -1);
    const locIdx = colMap.location ?? (isSevenCol ? 4 : 3);
    const descIdx = colMap.description ?? (isSevenCol ? 5 : 4);
    const evIdx = colMap.evidence ?? (isSevenCol ? 6 : 5);

    const id = (cells[idIdx] || '').replace(/\*|`/g, '').trim();
    if (!id || id === '-' || /^none$/i.test(id)) continue;
    const loc = parseLocation(cells[locIdx] || '');
    findings.push({
      id,
      severity: (cells[sevIdx] || '').replace(/\*|`/g, '').trim().toUpperCase(),
      status: (cells[stIdx] || '').replace(/\*|`/g, '').trim().toUpperCase(),
      lane: laneIdx >= 0 ? (cells[laneIdx] || '').replace(/\*|`/g, '').trim() || null : null,
      location: loc.location,
      file_path: loc.file_path,
      line: loc.line,
      description: redactSecrets((cells[descIdx] || '').trim()),
      evidence: redactSecrets((cells[evIdx] || '').trim()),
    });
  }

  return {
    exists: true,
    diff_basis: extractMetaField(lines, 'Diff\\s+Basis'),
    verify_cmd: extractMetaField(lines, 'Verify\\s+Command\\s*&\\s*Exit\\s+Code'),
    test_log: extractMetaField(lines, 'Test\\s+Log'),
    reviewer: extractMetaField(lines, 'Reviewer'),
    decision_maker: extractMetaField(lines, 'Decision\\s+Maker'),
    decision: extractMetaField(lines, 'Decision'),
    ac_status: acStatus,
    ac_parse_warning: acParseWarning,
    findings,
  };
}

export function parseExecReportSummary(raw) {
  if (!raw || typeof raw !== 'string') {
    return {
      exists: false,
      session_id: null,
      event_count: 0,
      last_text: '',
      last_text_truncated: false,
      errors: [],
      error_count: 0,
      errors_truncated: false,
    };
  }
  let sessionId = null;
  let lastText = '';
  let eventCount = 0;
  let totalErrors = 0;
  const errors = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed);
      eventCount += 1;
      const sid = ev.sessionID || ev.session_id || ev.part?.sessionID || ev.part?.session_id || ev.session?.id;
      if (sid && typeof sid === 'string') sessionId = sid;

      if (ev.type === 'text' && ev.part?.text) {
        lastText = String(ev.part.text);
      } else if (typeof ev.text === 'string' && ev.text.trim()) {
        lastText = ev.text;
      } else if (ev.type === 'message' && typeof ev.content === 'string') {
        lastText = ev.content;
      }

      if (ev.type === 'error' || ev.error) {
        totalErrors += 1;
        if (errors.length < EXEC_REPORT_MAX_ERRORS) {
          const errRaw = typeof ev.error === 'string' ? ev.error : JSON.stringify(ev.error || ev);
          errors.push(redactSecrets(errRaw).slice(0, 500));
        }
      }
    } catch {
      // Ignore non-JSON banner lines
    }
  }

  const redactedLast = redactSecrets(lastText);
  return {
    exists: true,
    session_id: sessionId,
    event_count: eventCount,
    last_text: redactedLast.slice(0, EXEC_REPORT_LAST_TEXT_LIMIT),
    last_text_truncated: redactedLast.length > EXEC_REPORT_LAST_TEXT_LIMIT,
    errors,
    error_count: totalErrors,
    errors_truncated: totalErrors > EXEC_REPORT_MAX_ERRORS,
  };
}

function buildExecReportLogSlice(report, rawText) {
  return {
    exists: report.exists,
    content: report.exists
      ? [
          `session_id: ${report.session_id || '—'}`,
          `events: ${report.event_count}`,
          report.error_count > 0
            ? `\n--- ERRORS (${report.errors.length}${report.errors_truncated ? ` of ${report.error_count}` : ''}) ---\n${report.errors.join('\n')}`
            : '',
          report.last_text ? `\n--- LAST ASSISTANT MESSAGE ---\n${report.last_text}` : '',
        ].filter(Boolean).join('\n')
      : '',
    size_bytes: rawText ? Buffer.byteLength(rawText, 'utf8') : 0,
    truncated: Boolean(report.last_text_truncated || report.errors_truncated),
  };
}

function isFrozenMatch(filePath, frozenRules) {
  const norm = foldPath(normalizeRelPath(filePath));
  if (!norm || norm.startsWith('.duo-loop/')) return false;
  return frozenRules.some((rule) => {
    const r = foldPath(rule);
    return r.endsWith('/') ? norm.startsWith(r) : norm === r;
  });
}

function collectGitGuardAndDiff(cwd, state) {
  const expectedBranch = state?.branch || null;
  const rawBaseCommit = state?.foundation_commit || null;
  const baseCommitValid = rawBaseCommit ? isValidGitRef(rawBaseCommit) : false;
  const baseCommit = baseCommitValid ? rawBaseCommit : null;
  const invalidBaseCommit = Boolean(rawBaseCommit && !baseCommitValid);
  const frozenNorm = Array.isArray(state?.frozen_files)
    ? state.frozen_files.map(normalizeRelPath).filter(Boolean)
    : [];

  const branchRes = runGitReadOnly(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const currentBranch = branchRes.ok ? branchRes.stdout : null;
  const branchMismatch = Boolean(expectedBranch && currentBranch && currentBranch !== expectedBranch);

  const changedMap = new Map();
  const untrackedRes = runGitReadOnly(cwd, ['ls-files', '--others', '--exclude-standard']);
  const untrackedSet = new Set();
  if (untrackedRes.ok && untrackedRes.stdout) {
    for (const line of untrackedRes.stdout.split(/\r?\n/)) {
      const norm = normalizeRelPath(line);
      if (!norm || norm.startsWith('.duo-loop/')) continue;
      untrackedSet.add(norm);
    }
  }

  let diffStat = '';
  if (baseCommit) {
    const statRes = runGitReadOnly(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--stat', baseCommit, '--']);
    if (statRes.ok) diffStat = statRes.stdout;

    const nameStatusRes = runGitReadOnly(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', '--no-renames', baseCommit, '--']);
    if (nameStatusRes.ok && nameStatusRes.stdout) {
      for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        const statusCode = (parts[0] || 'M').trim();
        const rel = normalizeRelPath(parts.length >= 3 ? parts[2] : parts[1]);
        if (!rel || rel.startsWith('.duo-loop/')) continue;
        changedMap.set(rel, statusCode);
      }
    }
  } else {
    // Keep leading space intact (trim: false) so ` M src/foo.ts` slices cleanly at index 3.
    const statusRes = runGitReadOnly(cwd, ['status', '--short', '--untracked-files=all', '--'], { trim: false });
    if (statusRes.ok && statusRes.stdout) {
      for (const line of statusRes.stdout.split(/\r?\n/)) {
        if (line.length < 4) continue;
        const statusCode = line.slice(0, 2).trim() || 'M';
        const rawPath = line.slice(3).trim();
        const rel = normalizeRelPath(rawPath.includes(' -> ') ? rawPath.split(' -> ').pop() : rawPath);
        if (!rel || rel.startsWith('.duo-loop/')) continue;
        if (statusCode === '??') untrackedSet.add(rel);
        else changedMap.set(rel, statusCode);
      }
    }
  }

  for (const rel of untrackedSet) {
    if (!changedMap.has(rel)) {
      changedMap.set(rel, 'U');
    }
  }

  const liveFrozenViolations = [];
  const files = [];
  const sortedEntries = Array.from(changedMap.entries()).sort((a, b) => a[0].localeCompare(b[0]));

  for (const [rel, changeStatus] of sortedEntries) {
    const isViolation = frozenNorm.length > 0 && isFrozenMatch(rel, frozenNorm);
    if (isViolation) liveFrozenViolations.push(rel);
    if (files.length < MAX_DIFF_FILES) {
      const confined = resolveConfinedFileUri(cwd, rel);
      files.push({
        path: rel,
        status: changeStatus,
        untracked: changeStatus === 'U',
        frozen_violation: isViolation,
        file_uri: confined.file_uri,
        file_exists: confined.file_exists,
      });
    }
  }

  return {
    is_git_repo: branchRes.ok,
    expected_branch: expectedBranch,
    current_branch: currentBranch,
    branch_mismatch: branchMismatch,
    base_commit: baseCommit,
    invalid_base_commit: invalidBaseCommit,
    diff_stat: redactSecrets(diffStat),
    total_changed_files: sortedEntries.length,
    truncated: sortedEntries.length > MAX_DIFF_FILES,
    files,
    live_frozen_violations: liveFrozenViolations,
  };
}

export function derivePhase(state, lock, branchMismatch, liveFrozenViolations, swarmLocks = null, laneMode = 'dual') {
  const isSingle = laneMode === 'single';
  const ORCH_F1 = 'Orchestrator Phase 1 (1A Neon High → 1B Helium High)';
  const SWARM_F2 = isSingle
    ? 'Phase 2 OpenCode Swarm (Single Lane · A1)'
    : 'Phase 2 OpenCode Swarm (A1 DeepSeek + A2 Muse Ember)';
  const AUDIT_F3A = 'Subagent Phase 3A · Helium XHigh (Read-Only)';
  const EVAL_F3B = 'Orchestrator Phase 3B · Neon High (Plan Mode = 1A)';

  if (swarmLocks && (swarmLocks['agent-01']?.active || (!isSingle && swarmLocks['agent-02']?.active))) {
    return { key: 'SWARM_RUNNING', step_index: 2, phase_code: 'Phase 2', label: 'Phase 2 · Swarm Running', actor: SWARM_F2, tone: 'active' };
  }
  if (lock?.active && lock.owner === 'swarm') {
    return { key: 'SWARM_RUNNING', step_index: 2, phase_code: 'Phase 2', label: 'Phase 2 · Swarm Running', actor: SWARM_F2, tone: 'active' };
  }
  if (swarmLocks && swarmLocks.integration?.active) {
    return { key: 'INTEGRATING', step_index: 3, phase_code: 'Phase 2', label: 'Phase 2 · Integrating', actor: 'Integration Gate (integration.lock)', tone: 'active' };
  }
  if (lock?.active && lock.owner === 'run') {
    const fState = String(state?.failover?.state || '').toUpperCase();
    if (fState === 'FALLBACK_ACTIVE') {
      return { key: 'FALLBACK_ACTIVE', step_index: 2, phase_code: 'Phase 2', label: 'Phase 2 · Fallback Active', actor: 'OpenCode CLI Fallback', tone: 'warning' };
    }
    if (fState === 'PRIMARY_RETRY') {
      return { key: 'PRIMARY_RETRY', step_index: 2, phase_code: 'Phase 2', label: 'Phase 2 · Primary Retry', actor: 'OpenCode CLI Primary Retry', tone: 'warning' };
    }
    if (fState === 'FAILOVER_CHECKPOINT') {
      return { key: 'FAILOVER_CHECKPOINT', step_index: 2, phase_code: 'Phase 2', label: 'Phase 2 · Failover Checkpoint', actor: 'OpenCode CLI Failover', tone: 'warning' };
    }
    return { key: 'OPENCODE_RUNNING', step_index: 2, phase_code: 'Phase 2', label: 'Phase 2 · OpenCode Running', actor: 'OpenCode CLI', tone: 'active' };
  }
  if (lock?.active && lock.owner === 'verify') {
    return { key: 'VERIFYING', step_index: 3, phase_code: 'Phase 3A', label: 'Phase 3A · Verifying', actor: AUDIT_F3A, tone: 'active' };
  }
  if (lock?.active && lock.owner === 'audit-check') {
    return { key: 'AUDITING', step_index: 3, phase_code: 'Phase 3A', label: 'Phase 3A · Audit Check', actor: AUDIT_F3A, tone: 'active' };
  }
  const status = String(state?.status || '').toUpperCase();
  if (status === 'PASS') {
    return { key: 'PASS', step_index: 4, phase_code: 'Phase 3B', label: 'Phase 3B · PASS', actor: `${EVAL_F3B} → User`, tone: 'success' };
  }
  if (status === 'REJECT') {
    return { key: 'REJECT', step_index: 4, phase_code: 'Phase 3B', label: 'Phase 3B · Rejected', actor: `${EVAL_F3B} → User`, tone: 'danger' };
  }
  if (branchMismatch || (Array.isArray(liveFrozenViolations) && liveFrozenViolations.length > 0)) {
    return { key: 'GUARD_BLOCKED', step_index: 3, phase_code: 'Phase 3A', label: 'Guard Blocked', actor: 'Deterministic Scope Guard', tone: 'danger' };
  }
  if (status === 'SWARM_RUNNING' || status === 'LOCKED') {
    return { key: status, step_index: 2, phase_code: 'Phase 2', label: status === 'LOCKED' ? 'Phase 2 · Locked' : 'Phase 2 · Swarm Running', actor: SWARM_F2, tone: 'active' };
  }
  if (status === 'REPAIRING') {
    return { key: 'REPAIRING', step_index: 2, phase_code: 'Phase 2', label: 'Phase 2 · Repairing', actor: SWARM_F2, tone: 'warning' };
  }
  if (status === 'INTEGRATING') {
    return { key: 'INTEGRATING', step_index: 3, phase_code: 'Phase 2', label: 'Phase 2 · Integrating', actor: 'Integration Gate (integration.lock)', tone: 'active' };
  }
  const dangerLabelMap = {
    REJECT: 'Phase 3B · Rejected',
    TIMEOUT: 'Phase 2 · Timed Out',
    STALL_TIMEOUT: 'Phase 2 · Stall Timeout',
    RATE_LIMITED: 'Phase 2 · Rate Limited',
    FREE_QUOTA_EXHAUSTED: 'Free Quota Exhausted',
    SCOPE_VIOLATION: 'Scope Violation',
    OWNERSHIP_VIOLATION: 'Ownership Violation',
    INTEGRATION_CONFLICT: 'Integration Conflict',
    INTEGRATION_TEST_FAILED: 'Integration Test Fail',
    INTEGRATION_ERROR: 'Integration Error',
    NOT_READY: 'Phase 2 · Not Ready',
    BASELINE_CHECK_FAILED: 'Baseline Check Failed',
    GLOBAL_AUTH_ERROR: 'Global Auth Error',
    AUDIT_ERROR: 'Audit Error',
    INCOMPLETE_NO_CHANGES: 'Incomplete Output',
    SELF_TEST_FAILED: 'Self-Test Failed',
    SYNTAX_ERROR: 'Syntax Error',
    CROSS_LANE_IMPORT: 'Cross-Lane Import',
    EXEC_ERROR: 'Exec Error',
    STOP_ESCALATION: 'Stop Escalation',
    MODEL_SWITCH_LIMIT_REACHED: 'Model Switch Cap',
    MAX_REWORK_REACHED: 'Phase 3B · Max Rework',
    MAX_REPLAN_REACHED: 'Phase 3B · Max Replan',
    MAX_SWARM_RUNS_REACHED: 'Max Swarm Runs',
    BUDGET_EXHAUSTED: 'Budget Exhausted',
  };
  if (Object.prototype.hasOwnProperty.call(dangerLabelMap, status)) {
    const is3B = ['REJECT', 'MAX_REWORK_REACHED', 'MAX_REPLAN_REACHED', 'MAX_SWARM_RUNS_REACHED', 'BUDGET_EXHAUSTED'].includes(status);
    const isInt = status.startsWith('INTEGRATION_');
    const is1B = status === 'BASELINE_CHECK_FAILED';
    return {
      key: status,
      step_index: is3B ? 4 : (isInt ? 3 : (is1B ? 1 : 2)),
      phase_code: is3B ? 'Phase 3B' : (is1B ? 'Phase 1B' : 'Phase 2'),
      label: dangerLabelMap[status],
      actor: is3B ? `${EVAL_F3B} → User` : (isInt ? 'Integration Gate → Phase 3B Neon (1A)' : (is1B ? ORCH_F1 : SWARM_F2)),
      tone: 'danger',
    };
  }
  if (status === 'REWORK') {
    return { key: 'REWORK', step_index: 4, phase_code: 'Phase 3B', label: 'Phase 3B · Rework', actor: EVAL_F3B, tone: 'warning' };
  }
  if (status === 'REPLAN' || status === 'L2') {
    return { key: 'REPLAN', step_index: 4, phase_code: 'Phase 3B', label: 'Phase 3B · Replan', actor: EVAL_F3B, tone: 'warning' };
  }
  if (status === 'EXECUTED') {
    const iter = Number(state?.iteration || 0);
    const hasActiveVerify = Boolean(iter >= 1 && state?.last_verify && Number(state.last_verify.iteration) === iter);
    const hasActiveAuditValid = Boolean(iter >= 1 && state?.audit_valid && Number(state?.audit_iteration || 0) === iter);
    if (hasActiveVerify && hasActiveAuditValid) {
      return { key: 'AWAITING_DECISION', step_index: 4, phase_code: 'Phase 3B', label: 'Phase 3B · Awaiting Decision', actor: EVAL_F3B, tone: 'active' };
    }
    if (hasActiveVerify) {
      return { key: 'AUDITING', step_index: 3, phase_code: 'Phase 3A', label: 'Phase 3A · Auditing', actor: AUDIT_F3A, tone: 'active' };
    }
    return { key: 'AWAITING_VERIFY', step_index: 3, phase_code: 'Phase 3A', label: 'Phase 3A · Awaiting Verify', actor: AUDIT_F3A, tone: 'active' };
  }
  if (status === 'INITIALIZED') {
    return { key: 'FOUNDATION_READY', step_index: 1, phase_code: 'Phase 1B', label: '1A/1B · Foundation Ready', actor: ORCH_F1, tone: 'active' };
  }
  return { key: status || 'IDLE', step_index: 1, phase_code: 'Phase 1A', label: status || 'Idle', actor: ORCH_F1, tone: 'idle' };
}

function listIterations(taskDir) {
  const iterMap = new Map();
  const ensure = (num) => {
    if (!iterMap.has(num)) {
      iterMap.set(num, {
        number: num,
        name: `iter-${pad2(num)}`,
        has_handoff: false,
        has_recovery: false,
        has_test_log: false,
        has_eval: false,
        has_findings: false,
        has_audit_report: false,
        has_exec_stderr: false,
        has_exec_report: false,
        has_batch_progress: false,
      });
    }
    return iterMap.get(num);
  };

  const scanRoot = (baseDir, isAgentDir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const m = entry.name.match(/^iter-(\d+)$/);
      if (!m) continue;
      const num = Number(m[1]);
      if (!Number.isInteger(num) || num < 1) continue;
      const dir = path.join(baseDir, entry.name);
      const rec = ensure(num);
      if (fs.existsSync(path.join(dir, 'handoff.md')) || (isAgentDir && fs.existsSync(path.join(baseDir, 'handoff.md')))) {
        rec.has_handoff = true;
      }
      if (fs.existsSync(path.join(dir, 'recovery.md'))) rec.has_recovery = true;
      if (fs.existsSync(path.join(dir, 'test.log'))) rec.has_test_log = true;
      if (fs.existsSync(path.join(dir, 'eval.md'))) rec.has_eval = true;
      if (fs.existsSync(path.join(dir, 'findings.md'))) rec.has_findings = true;
      if (fs.existsSync(path.join(dir, 'audit-report.md'))) rec.has_audit_report = true;
      if (fs.existsSync(path.join(dir, 'exec-stderr.log'))) rec.has_exec_stderr = true;
      if (fs.existsSync(path.join(dir, 'exec-report.jsonl'))) rec.has_exec_report = true;
      if (fs.existsSync(path.join(dir, 'batch-progress.md'))) rec.has_batch_progress = true;
    }
  };

  scanRoot(taskDir, false);
  scanRoot(path.join(taskDir, 'agent-01'), true);
  scanRoot(path.join(taskDir, 'agent-02'), true);

  return Array.from(iterMap.values()).sort((a, b) => a.number - b.number);
}

function resolveWorkspace({ cwd, roots = [], recentWorkspaces = [] }) {
  const candidates = [];
  const seen = new Set();
  const pushUnique = (p, source) => {
    if (!p || typeof p !== 'string' || p.includes('\0')) return;
    const resolved = path.resolve(p);
    const key = foldPath(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ path: resolved, source, exists: isDirectory(resolved), has_duo_loop: hasDuoLoop(resolved) });
  };

  for (const r of roots) pushUnique(r, 'root');
  for (const r of recentWorkspaces) pushUnique(r, 'recent');
  pushUnique(process.cwd(), 'cwd');

  let selected = null;
  let reason = 'none';
  let explicitMissing = false;

  if (cwd && typeof cwd === 'string') {
    const resolved = path.resolve(cwd);
    if (isDirectory(resolved)) {
      selected = resolved;
      reason = 'explicit';
      pushUnique(resolved, 'explicit');
    } else {
      explicitMissing = true;
      reason = 'explicit_not_found';
      return {
        selected: null,
        reason,
        explicit_missing: explicitMissing,
        available_workspaces: candidates.filter((c) => c.exists),
      };
    }
  }
  if (!selected) {
    const rootWithDuo = roots.map((r) => path.resolve(r)).find(hasDuoLoop);
    if (rootWithDuo) {
      selected = rootWithDuo;
      reason = 'root_with_duo_loop';
    }
  }
  if (!selected && hasDuoLoop(process.cwd())) {
    selected = path.resolve(process.cwd());
    reason = 'process_cwd_with_duo_loop';
  }
  if (!selected) {
    const recentWithDuo = recentWorkspaces.map((r) => path.resolve(r)).find(hasDuoLoop);
    if (recentWithDuo) {
      selected = recentWithDuo;
      reason = 'recent_with_duo_loop';
    }
  }
  if (!selected) {
    const validRoot = roots.map((r) => path.resolve(r)).find(isDirectory);
    if (validRoot) {
      selected = validRoot;
      reason = 'first_root';
    }
  }
  if (!selected) {
    const validRecent = recentWorkspaces.map((r) => path.resolve(r)).find(isDirectory);
    if (validRecent) {
      selected = validRecent;
      reason = 'first_recent';
    }
  }

  return {
    selected,
    reason,
    explicit_missing: false,
    available_workspaces: candidates.filter((c) => c.exists),
  };
}

function attachFindingFileUris(cwd, evalData) {
  if (!evalData || !Array.isArray(evalData.findings)) return evalData;
  return {
    ...evalData,
    findings: evalData.findings.map((f) => {
      if (!f.file_path) return { ...f, file_uri: null, file_exists: false };
      const confined = resolveConfinedFileUri(cwd, f.file_path);
      return {
        ...f,
        file_uri: confined.file_uri,
        file_exists: confined.file_exists,
      };
    }),
  };
}

function normalizeIntegration(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const status = typeof raw.status === 'string' && raw.status.trim()
    ? raw.status.trim().toUpperCase()
    : (raw.passed === true ? 'INTEGRATED' : 'UNKNOWN');
  const itest = raw.integration_test && typeof raw.integration_test === 'object'
    ? {
        ran: Boolean(raw.integration_test.ran),
        cmd: typeof raw.integration_test.cmd === 'string' ? redactSecrets(raw.integration_test.cmd) : null,
        exit_code: Number.isFinite(Number(raw.integration_test.exit_code)) ? Number(raw.integration_test.exit_code) : 0,
        passed: Boolean(raw.integration_test.passed),
      }
    : undefined;
  const conflicts = Array.isArray(raw.conflicts)
    ? raw.conflicts
        .filter((c) => c && typeof c === 'object')
        .map((c) => ({
          ...(typeof c.agent_id === 'string' ? { agent_id: c.agent_id } : {}),
          file: String(c.file || ''),
          reason: redactSecrets(String(c.reason || '')),
        }))
    : [];
  const iterNum = Number(raw.iteration);
  return {
    status,
    passed: Boolean(raw.passed),
    iteration: Number.isInteger(iterNum) && iterNum > 0 ? iterNum : null,
    integration_branch: typeof raw.integration_branch === 'string' ? raw.integration_branch : undefined,
    integrated_files: Array.isArray(raw.integrated_files) ? raw.integrated_files.map(String) : [],
    conflicts,
    integration_test: itest,
    error: typeof raw.error === 'string' && raw.error.trim() ? redactSecrets(raw.error) : null,
    rolled_back: raw.rolled_back === true,
    frozen_violations: Array.isArray(raw.frozen_violations) ? raw.frozen_violations.map(String) : [],
    ownership_violations: Array.isArray(raw.ownership_violations) ? raw.ownership_violations.map(String) : [],
  };
}

function computeCooldownSec(isoTs) {
  if (typeof isoTs !== 'string' || !isoTs.trim()) return null;
  const ms = Date.parse(isoTs);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round((ms - Date.now()) / 1000));
}

function normalizeQueueItem(raw, fallbackIndex, cooldownsById = null) {
  if (!raw || typeof raw !== 'object') {
    return {
      index: fallbackIndex,
      label: 'Unknown',
      id: '',
      available: false,
      status: 'UNKNOWN',
      owner: null,
      last_reason: null,
      cooldown_until: null,
      cooldown_sec: null,
      cooldown_category: null,
    };
  }
  const status = typeof raw.status === 'string' && raw.status.trim()
    ? raw.status.trim().toUpperCase()
    : 'UNKNOWN';
  const id = typeof raw.id === 'string' ? raw.id : '';
  const cd = (cooldownsById && id && typeof cooldownsById[id] === 'object') ? cooldownsById[id] : null;
  const cooldownUntil = typeof raw.cooldown_until === 'string' && raw.cooldown_until.trim()
    ? raw.cooldown_until.trim()
    : (typeof cd?.cooldown_until === 'string' && cd.cooldown_until.trim() ? cd.cooldown_until.trim() : null);
  const cooldownCategory = typeof cd?.category === 'string' && cd.category.trim() ? cd.category.trim() : null;
  return {
    index: Number.isFinite(Number(raw.index)) ? Number(raw.index) : fallbackIndex,
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : (id || 'Unknown'),
    id,
    available: Boolean(raw.available),
    status,
    owner: typeof raw.owner === 'string' ? raw.owner : null,
    last_reason: typeof raw.last_reason === 'string' && raw.last_reason.trim() ? redactSecrets(raw.last_reason) : null,
    cooldown_until: cooldownUntil,
    cooldown_sec: computeCooldownSec(cooldownUntil),
    cooldown_category: cooldownCategory,
  };
}

function buildCooldownList(cooldownsMap) {
  if (!cooldownsMap || typeof cooldownsMap !== 'object') return [];
  const items = [];
  for (const [model, info] of Object.entries(cooldownsMap)) {
    if (!info || typeof info !== 'object') continue;
    const until = typeof info.cooldown_until === 'string' && info.cooldown_until.trim() ? info.cooldown_until.trim() : null;
    if (!until) continue;
    items.push({
      model: String(model),
      cooldown_until: until,
      remaining_sec: computeCooldownSec(until),
      category: typeof info.category === 'string' ? info.category : null,
    });
  }
  items.sort((a, b) => Date.parse(a.cooldown_until) - Date.parse(b.cooldown_until));
  return items.slice(0, 12);
}

export function parseModelSwitchEvents(rawTail, agentId = null, maxEvents = 20) {
  if (!rawTail || typeof rawTail !== 'string') return [];
  const events = [];
  for (const rawLine of rawTail.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^\[([^\]]+)\]\s+state=(\S+)\s+event=(\S+)\s+from=(\S+)\s+to=(\S+)\s+category=(\S+)\s+reason=(.*)$/);
    if (m) {
      events.push({
        ts: m[1] || null,
        agent_id: agentId || 'task',
        state: m[2] || 'UNKNOWN',
        event: m[3] || 'EVENT',
        from: m[4] === '-' ? null : m[4],
        to: m[5] === '-' ? null : m[5],
        category: m[6] === '-' ? null : m[6],
        reason: redactSecrets((m[7] || '').trim()),
      });
      continue;
    }
    const legacy = line.match(/^\[([^\]]+)\]\s*(.*)$/);
    if (legacy) {
      events.push({
        ts: legacy[1] || null,
        agent_id: agentId || 'task',
        state: 'EVENT',
        event: 'LOG',
        from: null,
        to: null,
        category: null,
        reason: redactSecrets((legacy[2] || '').trim()),
      });
    }
  }
  return events.slice(-maxEvents);
}

function extractGraceSecFromSources(lastReason, events, kind) {
  const re = kind === 'stall'
    ? /stall\s+grace\s*\(\+?(\d+)s\)/i
    : /(?:active-tool\s+soft\s+|soft\s+)grace\s*\(\+?(\d+)s\)/i;
  if (typeof lastReason === 'string') {
    const m = lastReason.match(re);
    if (m) return Number(m[1]);
  }
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      const text = String(ev?.reason || '');
      const m = text.match(re);
      if (m) return Number(m[1]);
    }
  }
  return null;
}

function redactHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return {};
  const copy = { ...entry };
  if (typeof copy.failover_reason === 'string') copy.failover_reason = redactSecrets(copy.failover_reason);
  if (typeof copy.reason === 'string') copy.reason = redactSecrets(copy.reason);
  if (typeof copy.error === 'string') copy.error = redactSecrets(copy.error);
  if (typeof copy.note === 'string') copy.note = redactSecrets(copy.note);
  if (typeof copy.cmd === 'string') copy.cmd = redactSecrets(copy.cmd);
  if (Array.isArray(copy.issues)) copy.issues = copy.issues.map((x) => redactSecrets(String(x)));
  if (Array.isArray(copy.conflicts)) {
    copy.conflicts = copy.conflicts.map((c) => (c && typeof c === 'object' ? { ...c, reason: redactSecrets(String(c.reason || '')) } : c));
  }
  return copy;
}

export function buildMonitorSnapshot({
  cwd = null,
  taskId = null,
  iteration = null,
  roots = [],
  recentWorkspaces = [],
} = {}) {
  const generatedAt = new Date().toISOString();
  const ws = resolveWorkspace({ cwd, roots, recentWorkspaces });

  if (!ws.selected) {
    return {
      ok: !ws.explicit_missing,
      generated_at: generatedAt,
      mode: 'standby',
      reason: ws.explicit_missing ? 'explicit_not_found' : 'no_workspace',
      workspace: null,
      workspace_source: ws.reason,
      available_workspaces: ws.available_workspaces,
      tasks: [],
      selected_task_id: null,
      task: null,
    };
  }

  const tasks = listTasks(ws.selected);
  if (tasks.length === 0) {
    return {
      ok: true,
      generated_at: generatedAt,
      mode: 'standby',
      reason: hasDuoLoop(ws.selected) ? 'no_tasks' : 'no_duo_loop',
      workspace: ws.selected,
      workspace_source: ws.reason,
      available_workspaces: ws.available_workspaces,
      tasks: [],
      selected_task_id: null,
      task: null,
    };
  }

  const warnings = [];
  const requestedTaskMissing = Boolean(taskId && isValidTaskId(taskId) && !tasks.some((t) => t.task_id === taskId));
  if (requestedTaskMissing) {
    pushWarning(
      warnings,
      'REQUESTED_TASK_MISSING',
      taskId,
      `Requested task "${taskId}" has no valid state.json; showing "${tasks[0].task_id}" instead.`,
      'warn'
    );
  }

  const selectedTaskId = requestedTaskMissing
    ? tasks[0].task_id
    : (taskId && isValidTaskId(taskId) ? taskId : tasks[0].task_id);

  const taskDir = path.join(ws.selected, '.duo-loop', selectedTaskId);
  const stateRes = safeReadJsonWithWarning(path.join(taskDir, 'state.json'), warnings, selectedTaskId);
  const state = (stateRes.data && typeof stateRes.data === 'object' && !Array.isArray(stateRes.data)) ? stateRes.data : {};
  const lock = readLockStatus(taskDir);
  const specRaw = safeReadText(path.join(taskDir, 'spec.md'));
  const spec = parseSpecMarkdown(specRaw);
  const iterations = listIterations(taskDir);

  const stateIter = Number(state.iteration || 0);
  let selectedIter = null;
  if (Number.isInteger(iteration) && iteration >= 1 && iterations.some((i) => i.number === iteration)) {
    selectedIter = iteration;
  } else if (iterations.length > 0) {
    selectedIter = iterations.some((i) => i.number === stateIter)
      ? stateIter
      : iterations[iterations.length - 1].number;
  } else if (stateIter >= 1) {
    selectedIter = stateIter;
  }
  const isHistoricalIteration = Boolean(selectedIter !== null && stateIter > 0 && selectedIter !== stateIter);

  const emptySlice = { exists: false, content: '', size_bytes: 0, truncated: false };
  const iterName = selectedIter !== null ? `iter-${pad2(selectedIter)}` : null;
  const iterDir = iterName ? path.join(taskDir, iterName) : null;
  const a1IterDir = iterName ? path.join(taskDir, 'agent-01', iterName) : null;
  const a2IterDir = iterName ? path.join(taskDir, 'agent-02', iterName) : null;

  const ownershipRes = safeReadJsonWithWarning(path.join(taskDir, 'ownership.json'), warnings, `${selectedTaskId}/ownership.json`);
  const ownershipJson = ownershipRes.data;
  const registryRes = safeReadJsonWithWarning(path.join(taskDir, 'runner', 'model-registry.json'), warnings, `${selectedTaskId}/model-registry.json`);
  const registryJson = registryRes.data;
  const intFileRes = safeReadJsonWithWarning(path.join(taskDir, 'integration', 'result.json'), warnings, `${selectedTaskId}/integration/result.json`);
  const integrationJson = normalizeIntegration(intFileRes.data || state.integration || null);
  const swarmEnabled = Boolean(state.execution_mode === 'swarm' || ownershipJson);
  const laneMode = state.lane_mode === 'single' || ownershipJson?.mode === 'single' ? 'single' : 'dual';
  const activeLaneIds = laneMode === 'single' ? ['agent-01'] : ['agent-01', 'agent-02'];

  const evalRaw = iterDir ? safeReadText(path.join(iterDir, 'eval.md')) : null;
  const evalData = attachFindingFileUris(ws.selected, parseEvalMarkdown(evalRaw));
  if (evalData.ac_parse_warning) {
    pushWarning(warnings, 'AC_PARSE_WARNING', iterName || selectedTaskId, evalData.ac_parse_warning, 'warn');
  }

  const a1HandoffLog = readFirstExistingTail(
    [...(a1IterDir ? [path.join(a1IterDir, 'handoff.md')] : []), path.join(taskDir, 'agent-01', 'handoff.md')],
    24576
  );
  const a2HandoffLog = laneMode === 'single'
    ? emptySlice
    : readFirstExistingTail(
        [...(a2IterDir ? [path.join(a2IterDir, 'handoff.md')] : []), path.join(taskDir, 'agent-02', 'handoff.md')],
        24576
      );
  const rootHandoffLog = iterDir ? readBoundedTail(path.join(iterDir, 'handoff.md'), 24576) : emptySlice;
  const handoffLog = rootHandoffLog.exists
    ? rootHandoffLog
    : aggregateLabeledSlices([
        { label: 'agent-01', slice: a1HandoffLog },
        { label: 'agent-02', slice: a2HandoffLog },
      ]);

  const recoveryLog = iterDir ? readBoundedTail(path.join(iterDir, 'recovery.md'), 24576) : emptySlice;
  const a1ModelSwitchLog = readBoundedTail(path.join(taskDir, 'agent-01', 'model-switch.log'), 16384);
  const a2ModelSwitchLog = laneMode === 'single'
    ? emptySlice
    : readBoundedTail(path.join(taskDir, 'agent-02', 'model-switch.log'), 16384);
  const rootModelSwitchLog = readBoundedTail(path.join(taskDir, 'model-switch.log'), 16384);
  const modelSwitchLog = rootModelSwitchLog.exists
    ? rootModelSwitchLog
    : aggregateLabeledSlices([
        { label: 'agent-01', slice: a1ModelSwitchLog },
        { label: 'agent-02', slice: a2ModelSwitchLog },
      ]);

  const testLog = iterDir ? readBoundedTail(path.join(iterDir, 'test.log'), 24576) : emptySlice;
  const evalLog = iterDir ? readBoundedTail(path.join(iterDir, 'eval.md'), 24576) : emptySlice;
  const findingsLog = iterDir ? readBoundedTail(path.join(iterDir, 'findings.md'), 24576) : emptySlice;
  const auditReportLog = iterDir ? readBoundedTail(path.join(iterDir, 'audit-report.md'), 24576) : emptySlice;
  const contextBriefingLog = readBoundedTail(path.join(taskDir, 'context-briefing.md'), 24576);
  const baselineCheckLog = readBoundedTail(path.join(taskDir, 'baseline-check.log'), 16384);
  const integrationLog = readBoundedTail(path.join(taskDir, 'integration', 'integration.log'), 24576);

  const a1RecoveryLog = a1IterDir ? readBoundedTail(path.join(a1IterDir, 'recovery.md'), 24576) : emptySlice;
  const a2RecoveryLog = (laneMode === 'single' || !a2IterDir)
    ? emptySlice
    : readBoundedTail(path.join(a2IterDir, 'recovery.md'), 24576);
  const a1BatchProgressLog = a1IterDir ? readBoundedTail(path.join(a1IterDir, 'batch-progress.md'), 24576) : emptySlice;
  const a2BatchProgressLog = (laneMode === 'single' || !a2IterDir)
    ? emptySlice
    : readBoundedTail(path.join(a2IterDir, 'batch-progress.md'), 24576);
  const a1PeerContextLog = readBoundedTail(path.join(taskDir, 'runner', 'peer-context-agent-01.md'), 24576);
  const a2PeerContextLog = laneMode === 'single'
    ? emptySlice
    : readBoundedTail(path.join(taskDir, 'runner', 'peer-context-agent-02.md'), 24576);

  const a1StderrLog = a1IterDir ? readBoundedTail(path.join(a1IterDir, 'exec-stderr.log'), 16384) : emptySlice;
  const a2StderrLog = (laneMode === 'single' || !a2IterDir)
    ? emptySlice
    : readBoundedTail(path.join(a2IterDir, 'exec-stderr.log'), 16384);
  const rootStderrLog = iterDir ? readBoundedTail(path.join(iterDir, 'exec-stderr.log'), 16384) : emptySlice;
  const stderrLog = rootStderrLog.exists
    ? rootStderrLog
    : aggregateLabeledSlices([
        { label: 'agent-01', slice: a1StderrLog },
        { label: 'agent-02', slice: a2StderrLog },
      ]);

  const a1ReportRaw = a1IterDir ? safeReadText(path.join(a1IterDir, 'exec-report.jsonl')) : null;
  const a1ExecReport = parseExecReportSummary(a1ReportRaw);
  const a1ExecReportSlice = buildExecReportLogSlice(a1ExecReport, a1ReportRaw);

  const a2ReportRaw = (laneMode === 'single' || !a2IterDir) ? null : safeReadText(path.join(a2IterDir, 'exec-report.jsonl'));
  const a2ExecReport = parseExecReportSummary(a2ReportRaw);
  const a2ExecReportSlice = buildExecReportLogSlice(a2ExecReport, a2ReportRaw);

  const reportRaw = iterDir ? safeReadText(path.join(iterDir, 'exec-report.jsonl')) : null;
  const rootExecReport = parseExecReportSummary(reportRaw);
  const rootExecReportSlice = buildExecReportLogSlice(rootExecReport, reportRaw);

  const execReport = rootExecReport.exists
    ? rootExecReport
    : (a1ExecReport.exists ? a1ExecReport : a2ExecReport);
  const execReportSlice = rootExecReportSlice.exists
    ? rootExecReportSlice
    : aggregateLabeledSlices([
        { label: 'agent-01', slice: a1ExecReportSlice },
        { label: 'agent-02', slice: a2ExecReportSlice },
      ]);

  const swarmLocks = swarmEnabled ? {
    'agent-01': readLockStatus(path.join(taskDir, 'agent-01')),
    ...(laneMode === 'single' ? {} : { 'agent-02': readLockStatus(path.join(taskDir, 'agent-02')) }),
    coordinator: lock,
    integration: readLockStatus(path.join(taskDir, 'runner'), 'integration.lock'),
  } : null;

  const swarmAgents = swarmEnabled ? activeLaneIds.map((aid) => {
    const astRes = safeReadJsonWithWarning(path.join(taskDir, aid, 'state.json'), warnings, `${selectedTaskId}/${aid}/state.json`);
    const ast = (astRes.data && typeof astRes.data === 'object' && !Array.isArray(astRes.data)) ? astRes.data : {};
    const lk = swarmLocks[aid];
    const own = ownershipJson?.[aid] || {};
    const startMs = ast.started_at ? Date.parse(String(ast.started_at)) : NaN;
    const endMs = ast.finished_at ? Date.parse(String(ast.finished_at)) : Date.now();
    const elapsedSec = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? Math.round((endMs - startMs) / 1000)
      : null;
    const agentSwitchSlice = aid === 'agent-01' ? a1ModelSwitchLog : a2ModelSwitchLog;
    const switchTail = agentSwitchSlice?.exists ? agentSwitchSlice.content : (rootModelSwitchLog?.exists ? rootModelSwitchLog.content : '');
    const failoverEvents = parseModelSwitchEvents(switchTail, aid, 20);
    const lastReasonRedacted = typeof ast.last_reason === 'string' ? redactSecrets(ast.last_reason) : null;
    const graceExtraSec = Number.isFinite(Number(ast.grace_extra_sec)) && Number(ast.grace_extra_sec) > 0
      ? Number(ast.grace_extra_sec)
      : extractGraceSecFromSources(lastReasonRedacted, failoverEvents, 'soft');
    const stallGraceSec = Number.isFinite(Number(ast.stall_grace_sec)) && Number(ast.stall_grace_sec) > 0
      ? Number(ast.stall_grace_sec)
      : extractGraceSecFromSources(lastReasonRedacted, failoverEvents, 'stall');
    return {
      agent_id: aid,
      status: String(ast.status || 'INITIALIZED'),
      failover_state: String(ast.failover_state || 'PRIMARY_ACTIVE'),
      primary_model: ast.primary_model || own.primary_model || null,
      active_model: ast.active_model || own.primary_model || null,
      used_fallback: Boolean(ast.used_fallback),
      retry_count: Number(ast.retry_count || 0),
      repair_count: Number(ast.repair_count || 0),
      failover_count: Number(ast.failover_count || 0),
      checkpoint_resets: Number(ast.checkpoint_resets || 0),
      last_checkpoint_sha: ast.last_checkpoint_sha || null,
      session_id: ast.session_id || null,
      branch: ast.branch || null,
      worktree_dir: ast.worktree_dir || null,
      editable_files: Array.isArray(ast.editable_files) ? ast.editable_files : (Array.isArray(own.editable_files) ? own.editable_files : []),
      batch_mode: ast.batch_mode || 'auto',
      batch_source: ast.batch_source || 'single',
      batch_plan: Array.isArray(ast.batch_plan) ? ast.batch_plan : [],
      current_batch_index: Number(ast.current_batch_index || 0),
      completed_batches: Number(ast.completed_batches || 0),
      total_batches: Number(ast.total_batches || 0),
      batch_progress_file: ast.batch_progress_file || null,
      changed_files: Array.isArray(ast.changed_files) ? ast.changed_files.map((f) => redactSecrets(String(f))) : [],
      frozen_violations: Array.isArray(ast.frozen_violations) ? ast.frozen_violations : [],
      ownership_violations: Array.isArray(ast.ownership_violations) ? ast.ownership_violations : [],
      last_operation: typeof ast.last_operation === 'string' ? redactSecrets(ast.last_operation) : null,
      last_category: ast.last_category || null,
      last_reason: lastReasonRedacted,
      last_error: typeof ast.last_error === 'string' ? redactSecrets(ast.last_error) : null,
      heartbeat_at: typeof ast.heartbeat_at === 'string' ? ast.heartbeat_at : null,
      grace_extended: Boolean(ast.grace_extended),
      stall_grace_extended: Boolean(ast.stall_grace_extended),
      grace_extra_sec: graceExtraSec,
      stall_grace_sec: stallGraceSec,
      failover_events: failoverEvents,
      started_at: typeof ast.started_at === 'string' ? ast.started_at : null,
      finished_at: typeof ast.finished_at === 'string' ? ast.finished_at : null,
      elapsed_sec: elapsedSec,
      retry_after_ms: Number.isFinite(Number(ast.retry_after_ms)) ? Number(ast.retry_after_ms) : null,
      reset_at: typeof ast.reset_at === 'string' ? ast.reset_at : null,
      recovery_file: ast.recovery_file || null,
      lock_active: Boolean(lk?.active),
      history: Array.isArray(ast.history) ? ast.history.slice(-15).map(redactHistoryEntry) : [],
    };
  }) : [];

  const swarm = {
    enabled: swarmEnabled,
    lane_mode: laneMode,
    execution_profile: state.execution_profile || ownershipJson?.execution_profile || 'full-swarm',
    phase1b_core_files: Array.isArray(state.phase1b_core_files)
      ? state.phase1b_core_files
      : (Array.isArray(ownershipJson?.phase1b_core_files) ? ownershipJson.phase1b_core_files : []),
    ownership_sha256: state.ownership_sha256 || null,
    ownership: ownershipJson || null,
    workload: state.workload || null,
    agents: swarmAgents,
    queue: Array.isArray(registryJson?.queue) ? registryJson.queue.map((q, idx) => normalizeQueueItem(q, idx + 1, registryJson?.cooldowns)) : [],
    cooldowns: buildCooldownList(registryJson?.cooldowns),
    integration: integrationJson,
  };

  const git = collectGitGuardAndDiff(ws.selected, state);
  const phase = derivePhase(state, lock, git.branch_mismatch, git.live_frozen_violations, swarmLocks, laneMode);

  // Grab latest eval across iterations ONLY when selected iter lacks eval.md (never mask an existing
  // eval.md's unrecognized format), and track ac_eval_source_iteration explicitly (M-23).
  let overviewEval = evalData;
  let acEvalSourceIteration = evalData.exists && evalData.ac_status.length > 0 ? selectedIter : null;
  if (!evalData.exists) {
    for (let i = iterations.length - 1; i >= 0; i -= 1) {
      if (!iterations[i].has_eval) continue;
      const latestEvalRaw = safeReadText(path.join(taskDir, iterations[i].name, 'eval.md'));
      if (latestEvalRaw) {
        const parsed = attachFindingFileUris(ws.selected, parseEvalMarkdown(latestEvalRaw));
        if (parsed.ac_status.length > 0) {
          overviewEval = parsed;
          acEvalSourceIteration = iterations[i].number;
          if (selectedIter !== null && iterations[i].number !== selectedIter) {
            pushWarning(
              warnings,
              'AC_FALLBACK_SOURCE',
              iterName || selectedTaskId,
              `AC status shown from ${iterations[i].name} (no eval.md for ${iterName} yet).`,
              'warn'
            );
          }
          break;
        }
      }
    }
  }

  const acStatusById = new Map();
  for (const item of overviewEval.ac_status || []) {
    acStatusById.set(item.ac, item);
  }
  const mergedAc = (spec.acceptance_criteria || []).map((ac) => {
    const evalItem = acStatusById.get(ac.id);
    return {
      ...ac,
      eval_status: evalItem?.status || null,
      eval_evidence: evalItem?.evidence || null,
    };
  });

  const history = Array.isArray(state.history) ? state.history.slice(-60).map(redactHistoryEntry) : [];
  const rawFailover = state.failover && typeof state.failover === 'object' ? state.failover : {};
  const primaryModel = rawFailover.primary_model || state.model || null;
  const fallbackModel = rawFailover.fallback_model !== undefined
    ? rawFailover.fallback_model
    : (state.fallback_model !== undefined ? state.fallback_model : null);
  const failover = {
    state: String(rawFailover.state || 'PRIMARY_ACTIVE'),
    primary_model: primaryModel,
    fallback_model: fallbackModel,
    active_model: rawFailover.active_model || state.active_model || primaryModel,
    primary_status: String(rawFailover.primary_status || 'ACTIVE'),
    fallback_status: String(rawFailover.fallback_status || (fallbackModel ? 'STANDBY' : 'DISABLED')),
    retry_count: Number(rawFailover.retry_count || 0),
    failover_count: Number(rawFailover.failover_count || 0),
    last_category: rawFailover.last_category || null,
    last_reason: typeof rawFailover.last_reason === 'string' ? redactSecrets(rawFailover.last_reason) : null,
    last_switch_at: rawFailover.last_switch_at || null,
    recovery_file: rawFailover.recovery_file || null,
    git_checkpoint_available: rawFailover.git_checkpoint_available !== undefined
      ? Boolean(rawFailover.git_checkpoint_available)
      : Boolean(git.base_commit),
  };

  const baselineCheck = state.baseline_check && typeof state.baseline_check === 'object'
    ? {
        cmd: typeof state.baseline_check.cmd === 'string' ? redactSecrets(state.baseline_check.cmd) : null,
        passed: Boolean(state.baseline_check.passed),
        exit_code: Number.isFinite(Number(state.baseline_check.exit_code)) ? Number(state.baseline_check.exit_code) : null,
        at: typeof state.baseline_check.at === 'string' ? state.baseline_check.at : null,
      }
    : null;

  return {
    ok: true,
    generated_at: generatedAt,
    mode: 'active',
    reason: null,
    workspace: ws.selected,
    workspace_source: ws.reason,
    available_workspaces: ws.available_workspaces,
    tasks,
    selected_task_id: selectedTaskId,
    requested_task_missing: requestedTaskMissing,
    warnings,
    task: {
      task_id: selectedTaskId,
      state: {
        task_id: state.task_id || selectedTaskId,
        cwd: state.cwd || ws.selected,
        execution_mode: state.execution_mode || (ownershipJson ? 'swarm' : 'legacy'),
        model: state.model || null,
        fallback_model: fallbackModel,
        active_model: failover.active_model,
        max_rework: Number.isFinite(Number(state.max_rework)) && Number(state.max_rework) > 0 ? Number(state.max_rework) : null,
        replan_count: Number(state.replan_count || 0),
        max_replan: Number(state.max_replan || 3),
        swarm_runs: Number(state.swarm_runs || 0),
        max_swarm_runs: Number(state.max_swarm_runs || 7),
        audit_rounds: Number(state.audit_rounds || 0),
        max_audit_rounds: Number(state.max_audit_rounds || 2),
        audit_iteration: Number(state.audit_iteration || 0),
        plan_approved: Boolean(state.plan_approval?.approved),
        strict_plan: Boolean(state.strict_plan),
        plan_verified: Boolean(state.plan_verified),
        awaiting_human_approval: Boolean(state.awaiting_human_approval),
        final_decision_owner: typeof state.final_decision_owner === 'string' ? state.final_decision_owner : null,
        audit_valid: Boolean(state.audit_valid),
        baseline_check: baselineCheck,
        bypassed_guards: Array.isArray(state.bypassed_guards) ? state.bypassed_guards : [],
        budget: state.budget || null,
        foundation_commit: git.base_commit,
        foundation_tag: state.foundation_tag || null,
        branch: state.branch || null,
        iteration: stateIter,
        rework_count: Number(state.rework_count || 0),
        session_id: state.session_id || null,
        status: String(state.status || 'UNKNOWN'),
        frozen_files: Array.isArray(state.frozen_files) ? state.frozen_files.map(normalizeRelPath).filter(Boolean) : [],
        open_findings: Array.isArray(state.open_findings) ? state.open_findings : [],
        previous_open_findings: Array.isArray(state.previous_open_findings) ? state.previous_open_findings : [],
        last_verify: state.last_verify
          ? {
              ...state.last_verify,
              cmd: typeof state.last_verify.cmd === 'string' ? redactSecrets(state.last_verify.cmd) : '',
            }
          : null,
        last_error: typeof state.last_error === 'string' ? redactSecrets(state.last_error) : null,
        updated_at: state.updated_at || null,
      },
      failover,
      swarm,
      history,
      lock,
      phase,
      spec: {
        ...spec,
        merged_acceptance_criteria: mergedAc,
        ac_eval_source_iteration: acEvalSourceIteration,
        ac_parse_warning: evalData.ac_parse_warning || null,
      },
      git,
      iterations,
      selected_iteration: selectedIter,
      is_historical_iteration: isHistoricalIteration,
      ac_eval_source_iteration: acEvalSourceIteration,
      warnings,
      iteration_data: {
        number: selectedIter,
        name: iterName,
        logs_deferred: false,
        eval: evalData,
        exec_report: execReport,
        logs: {
          test_log: testLog,
          handoff_md: handoffLog,
          recovery_md: recoveryLog,
          model_switch_log: modelSwitchLog,
          integration_log: integrationLog,
          findings_md: findingsLog,
          audit_report_md: auditReportLog,
          context_briefing_md: contextBriefingLog,
          baseline_check_log: baselineCheckLog,
          a1_model_switch_log: a1ModelSwitchLog,
          a2_model_switch_log: a2ModelSwitchLog,
          a1_handoff_md: a1HandoffLog,
          a2_handoff_md: a2HandoffLog,
          a1_batch_progress_md: a1BatchProgressLog,
          a2_batch_progress_md: a2BatchProgressLog,
          a1_peer_context_md: a1PeerContextLog,
          a2_peer_context_md: a2PeerContextLog,
          a1_recovery_md: a1RecoveryLog,
          a2_recovery_md: a2RecoveryLog,
          a1_stderr: a1StderrLog,
          a2_stderr: a2StderrLog,
          a1_exec_report_summary: a1ExecReportSlice,
          a2_exec_report_summary: a2ExecReportSlice,
          eval_md: evalLog,
          exec_stderr: stderrLog,
          exec_report_summary: execReportSlice,
        },
      },
    },
  };
}

/**
 * Lean redacted snapshot for the model-visible `open_duo_monitor` tool:
 * strips large log bodies to metadata so secrets/300 KB tails stay out of LLM context.
 * The UI automatically calls app-only `duo_monitor_snapshot` to load full redacted logs.
 */
export function redactSnapshotForModel(snapshot) {
  if (!snapshot || snapshot.mode !== 'active' || !snapshot.task) return snapshot;
  const iterData = snapshot.task.iteration_data;
  const leanLogs = {};
  for (const [k, v] of Object.entries(iterData.logs || {})) {
    leanLogs[k] = {
      exists: Boolean(v?.exists),
      content: '',
      size_bytes: Number(v?.size_bytes || 0),
      truncated: Boolean(v?.truncated),
    };
  }
  const leanExecReport = {
    exists: Boolean(iterData.exec_report?.exists),
    session_id: iterData.exec_report?.session_id || null,
    event_count: Number(iterData.exec_report?.event_count || 0),
    error_count: Number(iterData.exec_report?.error_count || 0),
    last_text: '',
    last_text_truncated: Boolean(iterData.exec_report?.last_text_truncated),
    errors: [],
    errors_truncated: Boolean(iterData.exec_report?.errors_truncated),
  };
  const diffStat = String(snapshot.task.git?.diff_stat || '');
  return {
    ...snapshot,
    task: {
      ...snapshot.task,
      git: {
        ...snapshot.task.git,
        diff_stat: diffStat.length > 1000 ? `${diffStat.slice(0, 1000)}\n...(truncated)` : diffStat,
      },
      iteration_data: {
        ...iterData,
        logs_deferred: true,
        exec_report: leanExecReport,
        logs: leanLogs,
      },
    },
  };
}
