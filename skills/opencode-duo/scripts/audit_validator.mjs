/**
 * audit_validator.mjs — Plan quality, frozen-file checks, and finding-evidence validators.
 * Extracted from opencode_runner.mjs for modularity and isolated testing. Zero runtime dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  assertSafeChildPath,
  evaluateSwarmWorkload,
  isFrozenMatch,
  normalizeRelPath,
  validateOwnershipManifest,
} from './ownership_guard.mjs';
import { readJson, runGit } from './utils.mjs';

const SEVERITY_RANK = {
  BLOCKER: 4,
  CRITICAL: 4,
  KRITIS: 4,
  P0: 4,
  HIGH: 3,
  MAJOR: 3,
  MAYOR: 3,
  P1: 3,
  MEDIUM: 2,
  MODERATE: 2,
  P2: 2,
  MINOR: 1,
  LOW: 1,
  INFO: 1,
  NOTE: 1,
  P3: 1,
};

const CLOSED_STATUSES = new Set([
  'CLOSED',
  'RESOLVED',
  'FIXED',
  'VERIFIED',
  'VERIFIED_FIXED',
  'WONTFIX',
  'WONT_FIX',
  'DISMISSED',
  'FALSE_POSITIVE',
  'DUPLICATE',
]);

function createAuditError(message) {
  const err = new Error(message);
  err.code = 'AUDIT_ERROR';
  return err;
}

export function checkFrozenViolations(cwd, baseCommit, frozenFiles) {
  if (!baseCommit || !Array.isArray(frozenFiles) || frozenFiles.length === 0) return [];
  if (typeof baseCommit !== 'string' || baseCommit.startsWith('-')) {
    throw createAuditError(`checkFrozenViolations: invalid baseCommit "${baseCommit}"`);
  }
  const diff = runGit(cwd, ['diff', '--name-status', '--no-renames', '-z', baseCommit, '--'], { trim: false });
  if (!diff.ok) {
    throw createAuditError(`checkFrozenViolations: git diff failed: ${diff.stderr || `exit ${diff.status}`}`);
  }
  const untracked = runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], { trim: false });
  if (!untracked.ok) {
    throw createAuditError(`checkFrozenViolations: git ls-files failed: ${untracked.stderr || `exit ${untracked.status}`}`);
  }

  const changedSet = new Set();
  if (diff.stdout) {
    const tokens = diff.stdout.split('\0').filter((t) => t.length > 0);
    let i = 0;
    while (i < tokens.length) {
      const statusCode = tokens[i];
      i += 1;
      const kind = statusCode[0];
      if (kind === 'R' || kind === 'C') {
        if (i + 1 >= tokens.length) {
          throw createAuditError(`checkFrozenViolations: truncated git diff output for "${statusCode}"`);
        }
        const oldNorm = normalizeRelPath(tokens[i]);
        const newNorm = normalizeRelPath(tokens[i + 1]);
        i += 2;
        if (oldNorm && !oldNorm.toLowerCase().startsWith('.duo-loop/')) changedSet.add(oldNorm);
        if (newNorm && !newNorm.toLowerCase().startsWith('.duo-loop/')) changedSet.add(newNorm);
      } else {
        if (i >= tokens.length) {
          throw createAuditError(`checkFrozenViolations: truncated git diff output for "${statusCode}"`);
        }
        const norm = normalizeRelPath(tokens[i]);
        i += 1;
        if (norm && !norm.toLowerCase().startsWith('.duo-loop/')) changedSet.add(norm);
      }
    }
  }
  if (untracked.stdout) {
    for (const relRaw of untracked.stdout.split('\0')) {
      const norm = normalizeRelPath(relRaw);
      if (!norm || norm.toLowerCase().startsWith('.duo-loop/')) continue;
      changedSet.add(norm);
    }
  }
  return Array.from(changedSet).filter((file) => isFrozenMatch(file, frozenFiles));
}

function stripInlineFormatting(raw) {
  return String(raw || '')
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .trim();
}

function stripFencedAndHtmlComments(content) {
  const rawLines = String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const visibleLines = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inHtmlComment = false;
  let skippedBlocks = 0;

  for (const rawLine of rawLines) {
    if (inFence) {
      const closeMatch = rawLine.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      visibleLines.push('');
      continue;
    }

    let line = rawLine;
    // Strip single-line and multi-line HTML comments before checking fences or tables.
    let cleaned = '';
    let idx = 0;
    while (idx < line.length) {
      if (inHtmlComment) {
        const endIdx = line.indexOf('-->', idx);
        if (endIdx < 0) {
          idx = line.length;
          break;
        }
        inHtmlComment = false;
        idx = endIdx + 3;
        continue;
      }
      const startIdx = line.indexOf('<!--', idx);
      if (startIdx < 0) {
        cleaned += line.slice(idx);
        break;
      }
      cleaned += line.slice(idx, startIdx);
      inHtmlComment = true;
      skippedBlocks += 1;
      idx = startIdx + 4;
    }

    const fenceMatch = cleaned.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      skippedBlocks += 1;
      visibleLines.push('');
      continue;
    }
    visibleLines.push(cleaned);
  }
  return { lines: visibleLines, skippedBlocks };
}

function splitMarkdownTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;

  let start = 1;
  let end = trimmed.length;
  if (end > start && trimmed[end - 1] === '|') {
    let backslashes = 0;
    let k = end - 2;
    while (k >= start && trimmed[k] === '\\') {
      backslashes += 1;
      k -= 1;
    }
    if (backslashes % 2 === 0) end -= 1;
  }

  const inner = trimmed.slice(start, end);
  const cells = [];
  let buf = '';
  let codeTicks = 0;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length && inner[i + 1] === '|') {
      buf += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (i + run < inner.length && inner[i + run] === '`') run += 1;
      buf += '`'.repeat(run);
      if (codeTicks === 0) codeTicks = run;
      else if (codeTicks === run) codeTicks = 0;
      i += run - 1;
      continue;
    }
    if (ch === '|' && codeTicks === 0) {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function severityRank(sev) {
  return SEVERITY_RANK[String(sev || '').trim().toUpperCase()] || 0;
}

function mergeFindingEntries(map, incoming, warnings) {
  const key = incoming.id.toUpperCase();
  const existing = map.get(key);
  if (!existing) {
    map.set(key, {
      id: incoming.id,
      severity: incoming.severity || '',
      status: incoming.status || '',
      location: incoming.location || '',
      description: incoming.description || '',
      evidence: incoming.evidence || '',
    });
    return;
  }

  warnings.push(`Duplicate finding ID "${incoming.id}" merged (kept highest severity / non-closed status)`);
  const exRank = severityRank(existing.severity);
  const inRank = severityRank(incoming.severity);
  const severity = inRank > exRank
    ? incoming.severity
    : (inRank === exRank && !existing.severity && incoming.severity ? incoming.severity : existing.severity);

  const exStatus = String(existing.status || '').toUpperCase();
  const inStatus = String(incoming.status || '').toUpperCase();
  const exClosed = exStatus !== '' && CLOSED_STATUSES.has(exStatus);
  const inClosed = inStatus !== '' && CLOSED_STATUSES.has(inStatus);
  let status = existing.status;
  if (exClosed && !inClosed && inStatus) status = incoming.status;
  else if (!exStatus && inStatus) status = incoming.status;
  else if (exClosed && !inStatus) status = existing.status;
  else if (!exClosed && inClosed) status = existing.status;

  map.set(key, {
    id: existing.id,
    severity,
    status,
    location: existing.location || incoming.location || '',
    description: existing.description || incoming.description || '',
    evidence: existing.evidence || incoming.evidence || '',
  });
}

const INLINE_SEV_TOKEN_RE = /^(?:BLOCKER|CRITICAL|KRITIS|HIGH|MAJOR|MAYOR|MEDIUM|MODERATE|MINOR|LOW|INFO|P[0-3])$/i;
const INLINE_STATUS_TOKEN_RE = /^(?:OPEN|REOPENED|UNRESOLVED|IN_PROGRESS|BLOCKING|CLOSED|RESOLVED|FIXED|VERIFIED|VERIFIED_FIXED|WONTFIX|WONT_FIX|DISMISSED|FALSE_POSITIVE|DUPLICATE)$/i;
const INLINE_LABEL_TOKEN_RE = /^(?:SEVERITY|KEPARAHAN|STATUS)$/i;

function extractInlineHeaderMeta(headingTail) {
  const tail = String(headingTail || '');
  let severity = '';
  let status = '';

  // 1. Explicit key:value or key=value pairs (e.g. "severity: MAJOR", "status=CLOSED")
  const kvSev = tail.match(/\b(?:severity|keparahan)\s*[:=]\s*(BLOCKER|CRITICAL|KRITIS|HIGH|MAJOR|MAYOR|MEDIUM|MODERATE|MINOR|LOW|INFO|P[0-3])\b/i);
  if (kvSev) severity = kvSev[1].toUpperCase();
  const kvStatus = tail.match(/\bstatus\s*[:=]\s*(OPEN|REOPENED|UNRESOLVED|IN_PROGRESS|BLOCKING|CLOSED|RESOLVED|FIXED|VERIFIED|VERIFIED_FIXED|WONTFIX|WONT_FIX|DISMISSED|FALSE_POSITIVE|DUPLICATE)\b/i);
  if (kvStatus) status = kvStatus[1].toUpperCase();

  // 2. Compact delimited tag groups like [CRITICAL], (CLOSED), [MAJOR | OPEN] — never free-form title prose.
  for (const m of tail.matchAll(/\[([^\]]{1,48})\]|\(([^)]{1,48})\)/g)) {
    const inner = (m[1] ?? m[2] ?? '').trim();
    if (!inner) continue;
    const tokens = inner.split(/[\s,|/;:=]+/).filter(Boolean);
    if (tokens.length === 0 || tokens.length > 4) continue;
    const allMeta = tokens.every((t) => INLINE_SEV_TOKEN_RE.test(t) || INLINE_STATUS_TOKEN_RE.test(t) || INLINE_LABEL_TOKEN_RE.test(t));
    if (!allMeta) continue;
    for (const t of tokens) {
      if (!severity && INLINE_SEV_TOKEN_RE.test(t)) severity = t.toUpperCase();
      else if (!status && INLINE_STATUS_TOKEN_RE.test(t)) status = t.toUpperCase();
    }
  }

  // 3. Bare metadata-only heading tail (e.g. "### F-01 VERIFIED", "### F-01 MAJOR OPEN") — never free-form prose.
  const bareTokens = stripInlineFormatting(tail).split(/[\s,|/:-]+/).filter(Boolean);
  if (bareTokens.length > 0 && bareTokens.length <= 4 && bareTokens.every((t) => INLINE_SEV_TOKEN_RE.test(t) || INLINE_STATUS_TOKEN_RE.test(t) || INLINE_LABEL_TOKEN_RE.test(t))) {
    for (const t of bareTokens) {
      if (!severity && INLINE_SEV_TOKEN_RE.test(t)) severity = t.toUpperCase();
      else if (!status && INLINE_STATUS_TOKEN_RE.test(t)) status = t.toUpperCase();
    }
  }

  return { severity, status };
}

export function parseFindingsMarkdownWithMeta(content) {
  const rawContent = String(content || '').replace(/^\uFEFF/, '');
  const hasContent = rawContent.trim().length > 0;
  const map = new Map();
  const warnings = [];
  const formatErrors = [];
  const { lines, skippedBlocks } = stripFencedAndHtmlComments(rawContent);

  let headerCols = null;
  let tableHeaderLineCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const cells = splitMarkdownTableRow(line);
    if (!cells) {
      if (line.trim()) headerCols = null;
      continue;
    }
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;

    if (!headerCols) {
      const lower = cells.map((c) => stripInlineFormatting(c).toLowerCase());
      const idIdx = lower.findIndex((h) => h === 'id' || h.startsWith('id '));
      const sevIdx = lower.findIndex((h) => h.includes('severity') || h.includes('keparahan'));
      const statusIdx = lower.findIndex((h) => h === 'status');
      const locIdx = lower.findIndex((h) => h.includes('lokasi') || h.includes('location'));
      const evIdx = lower.findIndex((h) => h.includes('bukti') || h.includes('evidence') || h.includes('reproduksi'));
      const descIdx = lower.findIndex((h) => h.includes('deskripsi') || h.includes('description'));
      if (idIdx >= 0 && locIdx >= 0 && evIdx >= 0) {
        headerCols = { idIdx, sevIdx, statusIdx, locIdx, evIdx, descIdx };
        tableHeaderLineCount += 1;
      } else if (idIdx >= 0 && (sevIdx >= 0 || statusIdx >= 0 || locIdx >= 0 || evIdx >= 0 || descIdx >= 0 || lower.some((h) => /locat|lokas|eviden|bukt|reprod/.test(h)))) {
        formatErrors.push(`Malformed findings table header at line ${i + 1}: missing required ID/Location/Evidence column`);
      }
      continue;
    }

    const minCols = Math.max(headerCols.idIdx, headerCols.locIdx, headerCols.evIdx) + 1;
    if (cells.length < minCols) {
      warnings.push(`Table row at line ${i + 1} has ${cells.length} columns (expected >= ${minCols})`);
    }
    const rawId = stripInlineFormatting(cells[headerCols.idIdx] || '');
    if (!rawId || !/^F[-_A-Za-z0-9]+$/i.test(rawId)) continue;
    mergeFindingEntries(map, {
      id: rawId,
      severity: headerCols.sevIdx >= 0 ? stripInlineFormatting(cells[headerCols.sevIdx] || '').toUpperCase() : '',
      status: headerCols.statusIdx >= 0 ? stripInlineFormatting(cells[headerCols.statusIdx] || '').toUpperCase() : '',
      location: cells[headerCols.locIdx] || '',
      description: headerCols.descIdx >= 0 ? (cells[headerCols.descIdx] || '') : '',
      evidence: cells[headerCols.evIdx] || '',
    }, warnings);
  }

  let current = null;
  const flushCurrent = () => {
    if (current) {
      mergeFindingEntries(map, current, warnings);
      current = null;
    }
  };

  for (const line of lines) {
    const anyHeading = line.match(/^(#{1,6})\s+(.*)$/);
    if (anyHeading) {
      const headingBody = anyHeading[2];
      const findingHead = headingBody.match(/^(?:\*\*)?(?:Finding\s+)?(F-\d+[A-Za-z0-9_-]*)(?:\*\*)?\b(.*)$/i);
      flushCurrent();
      if (findingHead) {
        const meta = extractInlineHeaderMeta(findingHead[2] || '');
        current = {
          id: findingHead[1],
          severity: meta.severity,
          status: meta.status,
          location: '',
          description: '',
          evidence: '',
        };
      }
      continue;
    }

    const bulletHead = line.match(/^\s*[-*]\s*(?:\*\*)?(?:Finding\s+)?(F-\d+[A-Za-z0-9_-]*)(?:\*\*)?\b(.*)$/i);
    if (bulletHead) {
      flushCurrent();
      const meta = extractInlineHeaderMeta(bulletHead[2] || '');
      current = {
        id: bulletHead[1],
        severity: meta.severity,
        status: meta.status,
        location: '',
        description: '',
        evidence: '',
      };
      continue;
    }

    if (!current) continue;
    const sevMatch = line.match(/^\s*[-*]?\s*(?:\*\*)?(?:severity|keparahan)(?:\*\*)?\s*:\s*(.+)$/i);
    if (sevMatch) {
      current.severity = stripInlineFormatting(sevMatch[1]).toUpperCase();
      continue;
    }
    const statusMatch = line.match(/^\s*[-*]?\s*(?:\*\*)?status(?:\*\*)?\s*:\s*(.+)$/i);
    if (statusMatch) {
      current.status = stripInlineFormatting(statusMatch[1]).toUpperCase();
      continue;
    }
    const locMatch = line.match(/^\s*[-*]?\s*(?:\*\*)?(?:lokasi|location)(?:\*\*)?\s*:\s*(.+)$/i);
    if (locMatch) {
      current.location = locMatch[1].trim();
      continue;
    }
    const evMatch = line.match(/^\s*[-*]?\s*(?:\*\*)?(?:bukti(?:\s*\/\s*reproduksi)?|evidence|reproduksi)(?:\*\*)?\s*:\s*(.+)$/i);
    if (evMatch) {
      current.evidence = evMatch[1].trim();
      continue;
    }
    const descMatch = line.match(/^\s*[-*]?\s*(?:\*\*)?(?:deskripsi|description)(?:\*\*)?\s*:\s*(.+)$/i);
    if (descMatch) {
      current.description = descMatch[1].trim();
    }
  }
  flushCurrent();

  if (hasContent && map.size === 0 && tableHeaderLineCount === 0) {
    const visibleText = lines.join('\n');
    const unparsedIds = visibleText.match(/\bF-\d+[A-Za-z0-9_-]*\b/g);
    if (unparsedIds && unparsedIds.length > 0) {
      formatErrors.push(`Found unparsed finding reference(s) in findings.md: ${Array.from(new Set(unparsedIds)).slice(0, 5).join(', ')}`);
    }
  }

  return {
    ok: formatErrors.length === 0,
    findings: map,
    warnings,
    format_errors: formatErrors,
    errors: formatErrors,
    has_content: hasContent,
    skipped_blocks: skippedBlocks,
  };
}

export function parseFindingsMarkdown(content) {
  return parseFindingsMarkdownWithMeta(content).findings;
}

function extractLocationReference(cleanLoc) {
  const s = String(cleanLoc || '');
  const slashMatch = s.match(/(?:^|[\s(`"'\[])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)(?::(\d+)(?:-\d+)?)?/);
  if (slashMatch) {
    return { file: normalizeRelPath(slashMatch[1]), line: slashMatch[2] ? Number(slashMatch[2]) : null };
  }
  const fileMatch = s.match(/(?:^|[\s(`"'\[])([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.[A-Za-z][A-Za-z0-9]{0,9})(?::(\d+)(?:-\d+)?)?/);
  if (fileMatch) {
    const candidate = fileMatch[1].toLowerCase();
    if (['e.g', 'i.e', 'etc.c'].includes(candidate)) return null;
    return { file: normalizeRelPath(fileMatch[1]), line: fileMatch[2] ? Number(fileMatch[2]) : null };
  }
  return null;
}

export function validateFindingEvidence(findingsPath, findingIds, options = {}) {
  const repoCwd = typeof options === 'string' ? options : (options?.repoCwd || null);
  if (!fs.existsSync(findingsPath)) {
    return {
      ok: false,
      findings_file: findingsPath,
      verified: [],
      invalid: findingIds.map((id) => ({ id, reason: 'Missing findings.md for current iteration' })),
    };
  }
  const content = fs.readFileSync(findingsPath, 'utf8').replace(/^\uFEFF/, '');
  if (!content.trim()) {
    return {
      ok: false,
      findings_file: findingsPath,
      verified: [],
      invalid: findingIds.map((id) => ({ id, reason: 'findings.md is empty' })),
    };
  }

  const parsed = parseFindingsMarkdown(content);
  const placeholderRe = /^(?:[-–—?]+|n\/a|none|tbd|todo|fixme|unknown|placeholder|<[^>]+>)$/i;
  const todoLeadRe = /^(?:todo|tbd|fixme|hack|xxx|check|investigate|verify|look\s+into)\b/i;
  const symbolAnchorRe = /(?:#L\d+|:\d+|\b(?:line|baris)\s+\d+\b|#[A-Za-z_$][\w$]*|\b(?:function|class|const|let|var|def|fn|method)\s+[A-Za-z_$][\w$]*)/i;
  const concreteAnchorRe = /`[^`]*[A-Za-z_][^`]*`|[A-Za-z_./-]+:\d+|\b(?:exit|status|http)\s*[:=]?\s*\d+\b|\b(?:assert(?:ion)?|stdout|stderr|expected|actual|returns?|mengembalikan|menghasilkan|repro|curl|node|npm|pytest|vitest|jest|traceback|exception|typeerror|referenceerror|syntaxerror|error:|fail(?:ed|s|ure)?|pass(?:ed)?)\b|["'“”][A-Za-z_][^"'”]{2,}["'”]|[{[][^}\]]*[A-Za-z_][^}\]]*[}\]]/i;
  const strongOutputRe = /`[^`]*[A-Za-z_][^`]*`|\b(?:exit|status|http)\s*[:=]?\s*\d+\b|\b(?:expected|actual|returns?|mengembalikan|menghasilkan|stdout|stderr|assert(?:ion)?|traceback|typeerror|referenceerror|syntaxerror)\b/i;
  const speculativeStartRe = /^(dugaan|kemungkinan|sepertinya|kayaknya|mungkin|kira-kira|suspect(ed)?|maybe|probably|guess(ing)?|i think|seems? like)\b/i;

  const verified = [];
  const invalid = [];

  for (const id of findingIds) {
    const entry = parsed.get(String(id).toUpperCase());
    if (!entry) {
      invalid.push({ id, reason: `Finding "${id}" not found in findings.md table/blocks` });
      continue;
    }
    const rawLoc = String(entry.location || '').trim();
    const cleanLoc = stripInlineFormatting(rawLoc);
    const locRef = extractLocationReference(cleanLoc);
    if (!cleanLoc || placeholderRe.test(cleanLoc) || !locRef) {
      invalid.push({
        id,
        reason: `Missing concrete file/line location in findings.md (got "${cleanLoc || '(empty)'}")`,
      });
      continue;
    }
    const backtickTokens = Array.from(rawLoc.matchAll(/`([^`]+)`/g), (m) => m[1].trim());
    const hasSymbolInBackticks = backtickTokens.some(
      (tok) => !tok.includes('/') && tok.toLowerCase() !== locRef.file.toLowerCase() && /^[A-Za-z_$][\w$.()]*$/.test(tok)
    );
    const hasAnchor = Boolean(locRef.line) || symbolAnchorRe.test(rawLoc) || hasSymbolInBackticks;
    if (!hasAnchor) {
      invalid.push({
        id,
        reason: `Location must include ":line" or explicit symbol anchor in findings.md (got "${cleanLoc}")`,
      });
      continue;
    }
    if (repoCwd) {
      const safe = assertSafeChildPath(repoCwd, locRef.file, { rejectSymlink: true });
      if (!safe.ok) {
        invalid.push({ id, reason: `Referenced file rejected or escapes repoCwd: "${locRef.file}"` });
        continue;
      }
      let stat;
      try {
        stat = fs.lstatSync(safe.absPath);
      } catch {
        invalid.push({ id, reason: `Referenced file does not exist in repoCwd: "${locRef.file}"` });
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        invalid.push({ id, reason: `Referenced location is not a regular file: "${locRef.file}"` });
        continue;
      }
      if (locRef.line !== null) {
        try {
          const lineCount = Math.max(1, fs.readFileSync(safe.absPath, 'utf8').split(/\r?\n/).length);
          if (locRef.line < 1 || locRef.line > lineCount) {
            invalid.push({ id, reason: `Referenced line ${locRef.line} out of range (1..${lineCount}) in "${locRef.file}"` });
            continue;
          }
        } catch {
          invalid.push({ id, reason: `Cannot read referenced file "${locRef.file}" to verify line anchor` });
          continue;
        }
      }
    }

    const rawEv = String(entry.evidence || '').trim();
    const cleanEv = stripInlineFormatting(rawEv);
    if (!cleanEv || placeholderRe.test(cleanEv) || cleanEv.length < 10) {
      invalid.push({
        id,
        reason: `Evidence/reproduction is missing or too vague in findings.md (got "${cleanEv || '(empty)'}")`,
      });
      continue;
    }
    if (todoLeadRe.test(cleanEv) && !strongOutputRe.test(rawEv)) {
      invalid.push({
        id,
        reason: `Evidence looks like a TODO/placeholder without concrete output ("${cleanEv.slice(0, 80)}")`,
      });
      continue;
    }
    const hasConcreteAnchor = concreteAnchorRe.test(rawEv);
    if (!hasConcreteAnchor || (speculativeStartRe.test(cleanEv) && !strongOutputRe.test(rawEv))) {
      invalid.push({
        id,
        reason: `Evidence lacks concrete output/repro anchor ("${cleanEv.slice(0, 80)}")`,
      });
      continue;
    }
    verified.push({ id: entry.id, location: cleanLoc, evidence: cleanEv.slice(0, 200) });
  }

  return { ok: invalid.length === 0, findings_file: findingsPath, verified, invalid };
}

function extractMarkdownSection(content, headingPatterns) {
  const lines = String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let capturing = false;
  const outLines = [];
  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      if (capturing) break;
      const title = h2[1].trim();
      if (headingPatterns.some((re) => re.test(title))) capturing = true;
      continue;
    }
    if (capturing) outLines.push(line);
  }
  return capturing ? outLines.join('\n').trim() : null;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsExactOwnedFile(text, ownedFile) {
  const normalizedText = String(text || '').replace(/\\/g, '/');
  const normFile = normalizeRelPath(ownedFile);
  if (!normFile) return false;
  const escaped = escapeRegExp(normFile);
  const re = new RegExp(`(?<![A-Za-z0-9_./-])${escaped}(?![A-Za-z0-9_./-])`);
  return re.test(normalizedText);
}

export function evaluatePlanQuality(cwd, taskId, opts = {}) {
  const taskDir = path.join(path.resolve(cwd), '.duo-loop', taskId);
  const stateFile = path.join(taskDir, 'state.json');
  const errors = [];
  const warnings = [];
  const checks = {};

  let state = null;
  if (fs.existsSync(stateFile)) {
    try {
      state = readJson(stateFile);
    } catch (err) {
      errors.push(`Corrupt JSON in state.json: ${err?.message || err}`);
      checks['state.json'] = false;
    }
  }

  const placeholderRe = /<(?:Ringkasan|Kriteria|temuan|input\/output nyata|path\/to\/|Langkah konkret|Aturan lintas modul|exact\/file\/path)[^>]*>|\bTBD\b|\bTODO\s*:/i;

  const checkFile = (relName, minChars = 40) => {
    const abs = path.join(taskDir, relName);
    if (!fs.existsSync(abs)) {
      errors.push(`Missing required plan artifact: .duo-loop/${taskId}/${relName}`);
      checks[relName] = false;
      return null;
    }
    const text = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '').trim();
    if (text.length < minChars) {
      errors.push(`Plan artifact too short/empty: ${relName} (${text.length} chars, need >= ${minChars})`);
      checks[relName] = false;
      return text;
    }
    const proseOnly = stripFencedAndHtmlComments(text).lines.join('\n');
    if (placeholderRe.test(proseOnly)) {
      errors.push(`Unfilled template placeholder detected in ${relName}`);
      checks[relName] = false;
      return text;
    }
    checks[relName] = true;
    return text;
  };

  const specText = checkFile('spec.md', 120);
  if (specText) {
    const obj = extractMarkdownSection(specText, [/^objective/i, /^tujuan/i]);
    if (!obj || obj.length < 20) errors.push('spec.md missing substantive "## Objective" section');
    const arch = extractMarkdownSection(specText, [/^architecture/i, /^arsitektur/i]);
    if (!arch || arch.length < 20) errors.push('spec.md missing substantive "## Architecture & Data Flow" section');
    const blueprint = extractMarkdownSection(specText, [/^(?:skeletal\s+|phase\s*1b\s+)?foundation\s+blueprint/i]);
    if (!blueprint || blueprint.length < 20) errors.push('spec.md missing "## Skeletal Foundation Blueprint" section');
    const scope = extractMarkdownSection(specText, [/^scope\s+control/i, /^frozen\s+files/i]);
    if (!scope || !/frozen/i.test(scope)) errors.push('spec.md missing "## Scope Control" with Frozen Files list');
    const risks = extractMarkdownSection(specText, [/risk|edge\s*case|risiko/i]);
    if (!risks || risks.length < 20) errors.push('spec.md missing substantive "## Risks & Edge Cases" section');
    const ac = extractMarkdownSection(specText, [/^acceptance\s+criteria/i]);
    if (!ac || !/\bAC-\d+\b/i.test(ac)) errors.push('spec.md missing measurable Acceptance Criteria (AC-1, AC-2, ...)');
    const verifySec = extractMarkdownSection(specText, [/^verification/i, /^verifikasi/i]);
    if (!verifySec || (!/`[^`]+`/.test(verifySec) && !/^\s*[-*]\s+\S+/m.test(verifySec))) {
      errors.push('spec.md missing concrete "## Verification Commands"');
    }
    checks.spec_sections = errors.filter((e) => e.startsWith('spec.md')).length === 0;
  }

  checkFile('interfaces.md', 60);

  const ownPath = path.join(taskDir, 'ownership.json');
  let workload = null;
  if (!fs.existsSync(ownPath)) {
    errors.push(`Missing required plan artifact: .duo-loop/${taskId}/ownership.json`);
    checks['ownership.json'] = false;
  } else {
    let rawOwn = null;
    try {
      rawOwn = readJson(ownPath);
    } catch (err) {
      errors.push(`ownership.json: corrupt JSON: ${err?.message || err}`);
      checks['ownership.json'] = false;
    }
    if (rawOwn !== null) {
      const frozenFiles = Array.isArray(state?.frozen_files) ? state.frozen_files : [];
      const ownVal = validateOwnershipManifest(rawOwn, frozenFiles);
      if (!ownVal.ok) {
        errors.push(...ownVal.errors.map((e) => `ownership.json: ${e}`));
        checks['ownership.json'] = false;
      } else {
        checks['ownership.json'] = true;
        workload = evaluateSwarmWorkload(cwd, taskDir, ownVal.normalized, {
          allowImbalanced: Boolean(opts['allow-imbalanced']),
        });
        if (workload.blocked) errors.push(...workload.errors.map((e) => `workload: ${e}`));
        if (Array.isArray(workload.warnings)) warnings.push(...workload.warnings);

        if (ownVal.normalized.execution_profile === 'core-first') {
          if (specText && !/core[- ]first|phase1b_core/i.test(specText)) {
            errors.push('spec.md must document the Core-First profile and phase1b_core_files scope');
          }
          for (const coreFile of ownVal.normalized.phase1b_core_files || []) {
            const safeCore = assertSafeChildPath(cwd, coreFile, { rejectSymlink: true });
            if (!safeCore.ok) {
              errors.push(`phase1b_core_files: "${coreFile}" rejected (${safeCore.error})`);
              continue;
            }
            let coreStat;
            try {
              coreStat = fs.lstatSync(safeCore.absPath);
            } catch {
              errors.push(`phase1b_core_files: "${coreFile}" is missing — complete Phase 1B core code before plan-check`);
              continue;
            }
            if (coreStat.isSymbolicLink() || !coreStat.isFile() || coreStat.size === 0) {
              errors.push(`phase1b_core_files: "${coreFile}" must be a non-empty regular file`);
            }
          }
        }

        for (const agentId of ownVal.lanes) {
          const handoffRel = `${agentId}/handoff.md`;
          const hText = checkFile(handoffRel, 60);
          if (hText) {
            for (const ownedFile of ownVal.normalized[agentId].editable_files) {
              if (!containsExactOwnedFile(hText, ownedFile)) {
                errors.push(`${handoffRel} must explicitly list owned file "${ownedFile}"`);
                checks[handoffRel] = false;
              }
            }
            if (/(?:^|[\s`(])\.duo-loop[\\/]/m.test(hText)) {
              warnings.push(`${handoffRel}: references relative .duo-loop/... paths (not present inside isolated worktrees); prefer absolute paths.`);
            }
          }
          const laneCmds = [
            ownVal.normalized[agentId].self_test_cmd,
            ...((ownVal.normalized[agentId].batches || []).map((b) => b.self_test_cmd)),
          ].filter(Boolean);
          for (const cmd of laneCmds) {
            if (/(?:^|[\s"'&|;])(?:\.\\|\.\/)?\.venv[\\/]/i.test(cmd) && !fs.existsSync(path.join(cwd, '.venv'))) {
              warnings.push(`${agentId}: self_test_cmd references relative .venv but no .venv directory exists at repo root.`);
            }
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    plan_quality: errors.length === 0 ? 'READY' : 'INCOMPLETE_PLAN',
    task_id: taskId,
    checks,
    workload,
    warnings,
    errors,
  };
}
