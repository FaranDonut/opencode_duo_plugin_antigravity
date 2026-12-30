#!/usr/bin/env node
/**
 * context-enricher/server.mjs — Zero-dependency stdio MCP server for OpenCode Duo v3.6.0.
 * Calls local Ollama (`qwen3:4b-instruct`, Q4_K_M by default) with `think: false`, `stream: true`,
 * num_ctx=6144, num_predict=1024, num_gpu=34 (env OLLAMA_NUM_GPU override supported, incl. "auto"), 4-field JSON schema output,
 * notifications, `keep_alive: "10m"`, first-token timeout (300s), idle chunk gap timeout (90s),
 * and pre-Phase-2 unload helper.
 *
 * Strictly read-only enrichment for Phase 1A (Neon High); never replaces direct reading.
 * NEVER write to stdout except JSON-RPC messages when running as an MCP server.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '../skills/opencode-duo/scripts/failover_controller.mjs';
import { assertSafeChildPath } from '../skills/opencode-duo/scripts/ownership_guard.mjs';

export const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434';
export const DEFAULT_OLLAMA_MODEL = 'qwen3:4b-instruct';
export const DEFAULT_NUM_CTX = 6144;
export const DEFAULT_NUM_PREDICT = 1024;
export const DEFAULT_TEMPERATURE = 0.0;
export const DEFAULT_REPEAT_PENALTY = 1.1;
export const DEFAULT_NUM_GPU = 34;
export const DEFAULT_KEEP_ALIVE = '10m';
export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 300000;
export const DEFAULT_IDLE_TIMEOUT_MS = 90000;
export const DEFAULT_CHUNK_BYTES = 15 * 1024;
const MAX_FILES_TOTAL = 24;
const MAX_BYTES_PER_FILE = 48 * 1024;
const MAX_RAW_READ_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 240 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 3000;
export const PROMPT_OVERHEAD_TOKENS = 512;
export const MAX_PROMPT_TOKENS = DEFAULT_NUM_CTX - DEFAULT_NUM_PREDICT - PROMPT_OVERHEAD_TOKENS; // 4608
export const MAX_CHUNK_CONTENT_TOKENS = MAX_PROMPT_TOKENS - 600; // 4008 — leave headroom for objective, exports, and template.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const BRIEFING_JSON_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    summary: { type: 'string' },
    interfaces_and_dependencies: { type: 'array', items: { type: 'string' } },
    constraints_risks_unknowns: { type: 'array', items: { type: 'string' } },
    suggested_split_hints: { type: 'array', items: { type: 'string' } },
  },
  required: [
    'summary',
    'interfaces_and_dependencies',
    'constraints_risks_unknowns',
    'suggested_split_hints',
  ],
  additionalProperties: false,
});

function parseSingleNumGpu(val, sourceLabel) {
  if (typeof val === 'boolean') {
    throw new Error(`Invalid ${sourceLabel} value: boolean is not allowed`);
  }
  if (typeof val === 'number') {
    if (!Number.isInteger(val) || val < 0) {
      throw new Error(`Invalid ${sourceLabel} value: "${val}" (expected "auto" or non-negative integer)`);
    }
    return val;
  }
  if (typeof val !== 'string') {
    throw new Error(`Invalid ${sourceLabel} value: expected "auto" or non-negative integer`);
  }
  const trimmed = val.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${sourceLabel} value: whitespace/empty string is not allowed`);
  }
  if (trimmed.toLowerCase() === 'auto') return null;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${sourceLabel} value: "${val}" (expected "auto" or non-negative integer)`);
  }
  return Number(trimmed);
}

function resolveNumGpu(explicitNumGpu = null) {
  if (explicitNumGpu !== null && explicitNumGpu !== undefined) {
    return parseSingleNumGpu(explicitNumGpu, 'num_gpu');
  }
  const envVal = process.env.OLLAMA_NUM_GPU;
  if (envVal !== undefined && envVal !== '') {
    return parseSingleNumGpu(envVal, 'OLLAMA_NUM_GPU');
  }
  return parseSingleNumGpu(DEFAULT_NUM_GPU, 'DEFAULT_NUM_GPU');
}

function normalizeOllamaHost(rawHost) {
  const raw = String(rawHost || process.env.OLLAMA_HOST || DEFAULT_OLLAMA_HOST).trim().replace(/\/+$/, '');
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported OLLAMA_HOST protocol: ${parsed.protocol}`);
  }
  const hostLow = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostLow) && process.env.OLLAMA_ALLOW_REMOTE_HOST !== '1') {
    throw new Error(
      `Non-loopback OLLAMA_HOST "${parsed.hostname}" is blocked by default. Set OLLAMA_ALLOW_REMOTE_HOST=1 to allow remote hosts.`
    );
  }
  return parsed.origin;
}

function isSensitiveRelPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const segments = norm.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  // Block .git/config and anything under .git/
  if (segments.includes('.git')) return true;
  const base = segments[segments.length - 1];
  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example' && base !== '.env.sample')) {
    return true;
  }
  if (/\.(?:pem|key|p12|pfx)$/.test(base)) return true;
  if (/^id_(?:rsa|ed25519)(?:\.|$)/.test(base)) return true;
  if (base === 'credentials.json') return true;
  return false;
}

function estimateTokens(text) {
  // Conservative ~3 bytes/token estimate for dense code and JSON excerpts.
  return Math.ceil(Buffer.byteLength(String(text || ''), 'utf8') / 3);
}

function sliceUtf8Bytes(str, maxBytes) {
  const s = String(str || '');
  if (maxBytes <= 0) return { text: '', truncated: s.length > 0 };
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return { text: s, truncated: false };
  let end = maxBytes;
  // Step back off UTF-8 continuation bytes (10xxxxxx) to keep valid codepoint boundary.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function readBoundedFileText(absPath, maxRawBytes = MAX_RAW_READ_BYTES) {
  const fd = fs.openSync(absPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'Not a regular file' };
    const readLen = Math.min(stat.size, maxRawBytes);
    const buf = Buffer.alloc(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    let end = bytesRead;
    // Strip incomplete trailing UTF-8 sequence when capped at maxRawBytes.
    if (stat.size > bytesRead) {
      let cont = 0;
      while (end > 0 && cont < 4 && (buf[end - 1] & 0xc0) === 0x80) {
        end -= 1;
        cont += 1;
      }
      if (end > 0 && (buf[end - 1] & 0xc0) === 0xc0) {
        end -= 1;
      }
    }
    const rawText = buf.subarray(0, end).toString('utf8').replace(/^\uFEFF/, '');
    return {
      ok: true,
      rawText,
      fileSize: stat.size,
      rawTruncated: stat.size > end,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function modelMatches(target, availableNames) {
  const want = String(target || '').trim().toLowerCase();
  return availableNames.some((n) => {
    const low = String(n || '').trim().toLowerCase();
    return low === want || (!want.includes(':') && low === `${want}:latest`);
  });
}

function linkAbortSignals(outerSignal, innerController) {
  if (!outerSignal) return () => {};
  if (outerSignal.aborted) {
    innerController.abort(outerSignal.reason);
    return () => {};
  }
  const onAbort = () => innerController.abort(outerSignal.reason);
  outerSignal.addEventListener('abort', onAbort, { once: true });
  return () => outerSignal.removeEventListener('abort', onAbort);
}

export async function checkOllamaStatus({
  host = null,
  model = null,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const targetModel = String(model || process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL).trim();
  let origin;
  try {
    origin = normalizeOllamaHost(host);
  } catch (err) {
    return {
      ok: false,
      reachable: false,
      host: String(host || process.env.OLLAMA_HOST || DEFAULT_OLLAMA_HOST),
      model: targetModel,
      model_available: false,
      models: [],
      error: redactSecrets(err?.message || String(err)),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(`${origin}/api/tags`, { method: 'GET', signal: controller.signal });
    if (!res.ok) {
      return {
        ok: false,
        reachable: true,
        host: origin,
        model: targetModel,
        model_available: false,
        models: [],
        error: `Ollama HTTP ${res.status}`,
      };
    }
    const data = await res.json();
    const models = Array.isArray(data?.models)
      ? data.models.map((m) => String(m?.name || m?.model || '').trim()).filter(Boolean)
      : [];
    const available = modelMatches(targetModel, models);
    return {
      ok: available,
      reachable: true,
      host: origin,
      model: targetModel,
      model_available: available,
      models,
      ...(available ? {} : { error: `Model "${targetModel}" not found in Ollama (run: ollama pull ${targetModel})` }),
    };
  } catch (err) {
    const msg = err?.name === 'AbortError'
      ? `Ollama timed out after ${timeoutMs}ms`
      : (err?.message || String(err));
    return {
      ok: false,
      reachable: false,
      host: origin,
      model: targetModel,
      model_available: false,
      models: [],
      error: redactSecrets(msg),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function unloadOllamaModel({
  host = null,
  model = null,
  timeoutMs = 5000,
} = {}) {
  const targetModel = String(model || process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL).trim();
  let origin;
  try {
    origin = normalizeOllamaHost(host);
  } catch (err) {
    return { ok: false, unloaded: false, model: targetModel, error: redactSecrets(err?.message || String(err)) };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(`${origin}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ model: targetModel, keep_alive: 0, stream: false }),
    });
    return { ok: res.ok, unloaded: res.ok, model: targetModel, host: origin, status: res.status };
  } catch (err) {
    return { ok: false, unloaded: false, model: targetModel, host: origin, error: redactSecrets(err?.message || String(err)) };
  } finally {
    clearTimeout(timer);
  }
}

function readBoundedContextFiles(cwd, entryFiles = [], docFiles = []) {
  const rootDir = path.resolve(cwd || process.cwd());
  const seen = new Set();
  const readItems = [];
  const skipped = [];
  let totalBytes = 0;

  const queue = [
    ...(Array.isArray(entryFiles) ? entryFiles.map((f) => ({ role: 'entry', rel: f })) : []),
    ...(Array.isArray(docFiles) ? docFiles.map((f) => ({ role: 'doc', rel: f })) : []),
  ];

  if (queue.length > MAX_FILES_TOTAL) {
    skipped.push({ file: '(overflow)', reason: `Exceeded max ${MAX_FILES_TOTAL} files; extra files truncated.` });
  }

  for (const item of queue.slice(0, MAX_FILES_TOTAL)) {
    const safe = assertSafeChildPath(rootDir, item.rel, { rejectSymlink: true });
    if (!safe.ok) {
      skipped.push({ file: String(item.rel), reason: safe.error });
      continue;
    }
    if (isSensitiveRelPath(safe.relPath)) {
      skipped.push({ file: safe.relPath, reason: 'Blocked sensitive file' });
      continue;
    }
    const key = process.platform === 'win32' || process.platform === 'darwin'
      ? safe.relPath.toLowerCase()
      : safe.relPath;
    if (seen.has(key)) continue;
    seen.add(key);

    let lstat;
    try {
      lstat = fs.lstatSync(safe.absPath);
    } catch (err) {
      skipped.push({ file: safe.relPath, reason: err?.code === 'ENOENT' ? 'File not found' : (err?.message || 'stat failed') });
      continue;
    }
    if (lstat.isSymbolicLink()) {
      skipped.push({ file: safe.relPath, reason: 'Symlinks are blocked' });
      continue;
    }
    if (!lstat.isFile()) {
      skipped.push({ file: safe.relPath, reason: 'Not a regular file' });
      continue;
    }

    const remaining = MAX_TOTAL_BYTES - totalBytes;
    if (remaining <= 0) {
      skipped.push({ file: safe.relPath, reason: 'Total briefing context byte budget reached' });
      continue;
    }
    const sliceLimit = Math.min(MAX_BYTES_PER_FILE, remaining);
    let fileRead;
    try {
      fileRead = readBoundedFileText(safe.absPath, MAX_RAW_READ_BYTES);
    } catch (err) {
      skipped.push({ file: safe.relPath, reason: err?.message || 'read failed' });
      continue;
    }
    if (!fileRead.ok) {
      skipped.push({ file: safe.relPath, reason: fileRead.reason });
      continue;
    }
    // Redact the full bounded buffer before UTF-8 byte slicing so secrets are not split across boundaries.
    const redacted = redactSecrets(fileRead.rawText);
    const sliced = sliceUtf8Bytes(redacted, sliceLimit);
    const usedBytes = Buffer.byteLength(sliced.text, 'utf8');
    totalBytes += usedBytes;
    readItems.push({
      role: item.role,
      path: safe.relPath,
      bytes: usedBytes,
      truncated: fileRead.rawTruncated || sliced.truncated,
      content: sliced.text,
    });
  }

  return { readItems, skipped, totalBytes };
}

function splitLongLineUtf8(line, maxBytes) {
  const parts = [];
  let rest = line;
  while (Buffer.byteLength(rest, 'utf8') > maxBytes) {
    const chunk = sliceUtf8Bytes(rest, maxBytes);
    if (!chunk.text) break;
    // Prefer splitting cleanly on a delimiter near the end of the slice.
    const candidate = chunk.text;
    let cut = -1;
    for (const sep of [' ', ',', ';', '\t']) {
      const idx = candidate.lastIndexOf(sep);
      if (idx >= Math.floor(candidate.length * 0.6)) {
        cut = Math.max(cut, idx + 1);
      }
    }
    const piece = cut > 0 ? candidate.slice(0, cut) : candidate;
    parts.push(piece);
    rest = rest.slice(piece.length);
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

function splitSingleItem(item, maxBytes) {
  const raw = item.content || '';
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return [item];
  const rawLines = raw.split(/\r?\n/);
  const lines = [];
  for (const line of rawLines) {
    if (Buffer.byteLength(line, 'utf8') + 1 > maxBytes) {
      lines.push(...splitLongLineUtf8(line, Math.max(256, maxBytes - 1)));
    } else {
      lines.push(line);
    }
  }
  const parts = [];
  let buf = [];
  let bufBytes = 0;
  for (const line of lines) {
    const lb = Buffer.byteLength(line, 'utf8') + 1;
    if (buf.length > 0 && bufBytes + lb > maxBytes) {
      parts.push(buf.join('\n'));
      buf = [line];
      bufBytes = lb;
    } else {
      buf.push(line);
      bufBytes += lb;
    }
  }
  if (buf.length > 0) parts.push(buf.join('\n'));
  return parts.map((content, idx) => ({
    role: item.role,
    path: `${item.path} [part ${idx + 1}/${parts.length}]`,
    bytes: Buffer.byteLength(content, 'utf8'),
    truncated: item.truncated,
    content,
  }));
}

export function chunkReadItems(readItems, maxChunkBytes = DEFAULT_CHUNK_BYTES) {
  // Enforce both byte limit and conservative num_ctx token headroom (~3 bytes/token).
  const effectiveMaxBytes = Math.max(1024, Math.min(maxChunkBytes, MAX_CHUNK_CONTENT_TOKENS * 3));
  const expanded = readItems.flatMap((it) => splitSingleItem(it, effectiveMaxBytes));
  const chunks = [];
  let current = [];
  let curBytes = 0;
  let curTokens = 0;
  for (const item of expanded) {
    const b = Buffer.byteLength(item.content, 'utf8');
    const tok = estimateTokens(item.content);
    if (current.length > 0 && (curBytes + b > effectiveMaxBytes || curTokens + tok > MAX_CHUNK_CONTENT_TOKENS)) {
      chunks.push(current);
      current = [item];
      curBytes = b;
      curTokens = tok;
    } else {
      current.push(item);
      curBytes += b;
      curTokens += tok;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

const STDLIB_NOISE_RE = /^(?:fs|path|Math|JSON|Buffer|Object|Array|String|Number|Boolean|RegExp|Promise|Date|URL|Map|Set|Error|console|process|setTimeout|clearTimeout|setInterval|clearInterval|fetch|AbortController|TextDecoder|TextEncoder|readline|http|https|crypto|child_process)\b\.?/i;

function stripJsCommentsPreserveLines(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  let state = 'code'; // code | single | double | template | line_comment | block_comment
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'line_comment') {
      if (ch === '\n') {
        out.push('\n');
        state = 'code';
      }
      i += 1;
      continue;
    }
    if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
      } else {
        if (ch === '\n') out.push('\n');
        i += 1;
      }
      continue;
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      if (ch === '\\' && i + 1 < n) {
        if (state === 'template' && next === '\n') out.push('\n');
        i += 2;
        continue;
      }
      if ((state === 'single' && ch === '\'') || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) {
        out.push(ch);
        state = 'code';
      } else if (ch === '\n') {
        out.push('\n');
      }
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      state = 'line_comment';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block_comment';
      i += 2;
      continue;
    }
    if (ch === '\'') {
      state = 'single';
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = 'double';
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '`') {
      state = 'template';
      out.push(ch);
      i += 1;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

function stripPyComments(src) {
  return String(src || '')
    .split(/\r?\n/)
    .map((line) => (line.trimStart().startsWith('#') ? '' : line))
    .join('\n');
}

export function extractDeterministicExports(readItems = []) {
  const byFile = new Map();
  for (const item of readItems) {
    const filePath = String(item.path || '').replace(/\s+\[part \d+\/\d+\]$/, '');
    if (!/\.(?:[mc]?[jt]sx?|py|go)$/i.test(filePath)) continue;
    const rawText = String(item.content || '');
    const found = byFile.get(filePath) || new Set();
    if (/\.py$/i.test(filePath)) {
      const text = stripPyComments(rawText);
      for (const m of text.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z][A-Za-z0-9_]*)\b/gm)) {
        if (!m[1].startsWith('_')) found.add(m[1]);
      }
    } else if (/\.go$/i.test(filePath)) {
      const text = stripJsCommentsPreserveLines(rawText);
      for (const m of text.matchAll(/^(?:func|type)\s+([A-Z][A-Za-z0-9_]*)\b/gm)) {
        found.add(m[1]);
      }
    } else {
      const text = stripJsCommentsPreserveLines(rawText);
      for (const m of text.matchAll(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm)) {
        found.add(m[1]);
      }
      // export { a, b as c, type Foo }
      for (const m of text.matchAll(/^\s*export\s+(?:type\s+)?\{([^}]+)\}/gm)) {
        for (const entry of m[1].split(',')) {
          const cleaned = entry.replace(/^\s*type\s+/, '').trim();
          if (!cleaned) continue;
          const parts = cleaned.split(/\s+as\s+/);
          const exported = (parts[1] || parts[0]).trim();
          if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exported)) found.add(exported);
        }
      }
      // export default someIdentifier (excluding inline declarations handled above)
      for (const m of text.matchAll(/^\s*export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*;?\s*$/gm)) {
        if (!/^(?:function|class|async|new|true|false|null|undefined)$/.test(m[1])) {
          found.add(m[1]);
        }
      }
      // module.exports = { a, b } or module.exports = Foo
      for (const m of text.matchAll(/^\s*module\.exports\s*=\s*\{([^}]+)\}/gm)) {
        for (const entry of m[1].split(',')) {
          const key = entry.split(':')[0].trim();
          if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) found.add(key);
        }
      }
      for (const m of text.matchAll(/^\s*module\.exports\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*;?\s*$/gm)) {
        if (!/^(?:function|class|async|new|true|false|null|undefined)$/.test(m[1])) {
          found.add(m[1]);
        }
      }
      for (const m of text.matchAll(/^\s*(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gm)) {
        found.add(m[1]);
      }
    }
    if (found.size > 0) byFile.set(filePath, found);
  }
  return Array.from(byFile.entries()).map(([file, set]) => ({
    file,
    symbols: Array.from(set),
  }));
}

function formatDeterministicExportLines(exportsList = []) {
  return exportsList.map((entry) => `${entry.file}: ${entry.symbols.join(', ')}`);
}

function filterNoiseSymbols(items = []) {
  return items.filter((raw) => {
    const s = String(raw || '').trim();
    if (!s) return false;
    const token = s.includes(':') ? s.split(':').slice(1).join(':').trim() : s;
    const head = token.split(/[\s(,/]/)[0];
    if (STDLIB_NOISE_RE.test(token) && !s.includes('/')) return false;
    if (/^(?:split|slice|join|map|filter|reduce|forEach|subarray|toString|trim|replace|push|includes|test|match|stringify|parse)$/i.test(head) && !s.includes(':')) return false;
    return true;
  });
}

function buildChunkPrompt(objective, chunkItems, chunkIndex, totalChunks, skipped, chunkExports = []) {
  const sections = chunkItems.map((it) => {
    const note = it.truncated ? ' [TRUNCATED]' : '';
    return `### [${it.role.toUpperCase()}] ${it.path}${note}\n\`\`\`\n${it.content}\n\`\`\``;
  });
  const skipNote = chunkIndex === 0 && skipped.length > 0
    ? `\nSkipped files:\n${skipped.map((s) => `- ${s.file}: ${s.reason}`).join('\n')}`
    : '';
  const exportRef = chunkExports.length > 0
    ? `\nKnown exports (reference only; do not re-list):\n${formatDeterministicExportLines(chunkExports).map((l) => `- ${l}`).join('\n')}`
    : '';
  const objText = objective ? `\nTask Objective:\n${redactSecrets(String(objective)).slice(0, 1200)}` : '';
  const prompt = [
    `Chunk ${chunkIndex + 1}/${totalChunks} for OpenCode Duo v3.6.0 CONTEXT_BRIEFING.`,
    'Return compact factual JSON with ONLY summary, interfaces_and_dependencies, constraints_risks_unknowns, and suggested_split_hints.',
    'Rules: summary = 2-3 sentences max; each array <= 8 concise items. Do NOT invent facts.',
    objText,
    exportRef,
    '\nSource Excerpts:\n',
    sections.join('\n\n'),
    skipNote,
  ].filter(Boolean).join('\n');

  if (estimateTokens(prompt) <= MAX_PROMPT_TOKENS) return prompt;
  // Shed optional skip/export notes before failing context budget.
  const trimmed = [
    `Chunk ${chunkIndex + 1}/${totalChunks} for OpenCode Duo v3.6.0 CONTEXT_BRIEFING.`,
    'Return compact factual JSON with ONLY summary, interfaces_and_dependencies, constraints_risks_unknowns, and suggested_split_hints.',
    'Rules: summary = 2-3 sentences max; each array <= 8 concise items. Do NOT invent facts.',
    objText ? objText.slice(0, 600) : '',
    '\nSource Excerpts:\n',
    sections.join('\n\n'),
  ].filter(Boolean).join('\n');
  if (estimateTokens(trimmed) > DEFAULT_NUM_CTX - DEFAULT_NUM_PREDICT - 256) {
    throw new Error(`Chunk ${chunkIndex + 1}/${totalChunks} exceeds prompt token budget (${estimateTokens(trimmed)} > ${DEFAULT_NUM_CTX - DEFAULT_NUM_PREDICT - 256})`);
  }
  return trimmed;
}

function buildSynthesisPrompt(objective, chunkResults) {
  const objText = objective ? `\nTask Objective:\n${redactSecrets(String(objective)).slice(0, 1000)}` : '';
  const header = [
    `Synthesize these ${chunkResults.length} factual chunk extracts into one compact JSON with ONLY summary, interfaces_and_dependencies, constraints_risks_unknowns, and suggested_split_hints.`,
    'Rules: summary = 2-3 sentences max; deduplicate; each array <= 10 concise items. Do NOT invent facts.',
    objText,
    '\nChunk JSON Extracts:\n',
  ].filter(Boolean).join('\n');

  const full = `${header}\n${JSON.stringify(chunkResults)}`;
  if (estimateTokens(full) <= MAX_PROMPT_TOKENS) return full;

  const capItems = (arr, n) => (Array.isArray(arr) ? arr.slice(0, n).map((s) => String(s).slice(0, 160)) : []);
  const compacted = chunkResults.map((r) => ({
    summary: String(r.summary || '').slice(0, 260),
    interfaces_and_dependencies: capItems(r.interfaces_and_dependencies, 4),
    constraints_risks_unknowns: capItems(r.constraints_risks_unknowns, 4),
    suggested_split_hints: capItems(r.suggested_split_hints, 4),
  }));
  const compactPrompt = `${header}\n${JSON.stringify(compacted)}`;
  if (estimateTokens(compactPrompt) <= DEFAULT_NUM_CTX - DEFAULT_NUM_PREDICT - 256) return compactPrompt;

  const maxJsonBytes = Math.max(1024, (MAX_PROMPT_TOKENS - estimateTokens(header)) * 3);
  const sliced = sliceUtf8Bytes(JSON.stringify(compacted), maxJsonBytes);
  return `${header}\n${sliced.text}${sliced.truncated ? ' [TRUNCATED]' : ''}`;
}

function parseStructuredBriefing(rawText, deterministicExports = []) {
  const cleaned = String(rawText || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!cleaned) return { structured: null, markdown: '' };
  try {
    const obj = JSON.parse(cleaned);
    if (obj && typeof obj === 'object' && typeof obj.summary === 'string') {
      const normArr = (v, cap = 10) => Array.isArray(v)
        ? Array.from(new Set(v.map((x) => String(x || '').trim()).filter(Boolean))).slice(0, cap)
        : [];
      const pinnedExports = formatDeterministicExportLines(deterministicExports);
      const fallbackSymbols = pinnedExports.length > 0
        ? pinnedExports
        : filterNoiseSymbols(normArr(obj.key_files_and_symbols, 12));
      const structured = {
        summary: redactSecrets(obj.summary.trim()),
        key_files_and_symbols: fallbackSymbols.map((x) => redactSecrets(x)),
        interfaces_and_dependencies: normArr(obj.interfaces_and_dependencies).map((x) => redactSecrets(x)),
        constraints_risks_unknowns: normArr(obj.constraints_risks_unknowns).map((x) => redactSecrets(x)),
        suggested_split_hints: normArr(obj.suggested_split_hints).map((x) => redactSecrets(x)),
      };
      const fmtList = (items) => (items.length > 0 ? items.map((x) => `- ${x}`).join('\n') : '- (none)');
      const markdown = [
        '## Summary',
        structured.summary || '(empty)',
        '',
        '## Key Files & Symbols',
        fmtList(structured.key_files_and_symbols),
        '',
        '## Interfaces & Dependencies',
        fmtList(structured.interfaces_and_dependencies),
        '',
        '## Constraints, Risks & Unknowns',
        fmtList(structured.constraints_risks_unknowns),
        '',
        '## Suggested Split Hints (A1 vs A2)',
        fmtList(structured.suggested_split_hints),
      ].join('\n');
      return { structured, markdown: redactSecrets(markdown) };
    }
  } catch {
    // Allow plain Markdown fallback (e.g., legacy mocks)
  }
  return { structured: null, markdown: redactSecrets(cleaned) };
}

async function callOllamaChatStream({
  origin,
  model,
  prompt,
  firstTokenTimeoutMs = DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  numGpu = null,
  signal = null,
}) {
  const controller = new AbortController();
  const unlinkOuter = linkAbortSignals(signal, controller);
  let timedOutReason = null;
  let sawFirstChunk = false;

  const firstTimer = setTimeout(() => {
    if (!sawFirstChunk) {
      timedOutReason = `Ollama first token timed out after ${firstTokenTimeoutMs}ms`;
      controller.abort();
    }
  }, firstTokenTimeoutMs);
  if (typeof firstTimer.unref === 'function') firstTimer.unref();

  let idleTimer = null;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOutReason = `Ollama stream stalled (no chunk for ${idleTimeoutMs}ms)`;
      controller.abort();
    }, idleTimeoutMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };

  const resolvedNumGpu = resolveNumGpu(numGpu);
  try {
    const res = await fetch(`${origin}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        stream: true,
        think: false,
        keep_alive: DEFAULT_KEEP_ALIVE,
        format: BRIEFING_JSON_SCHEMA,
        messages: [
          {
            role: 'system',
            content: 'Return only factual JSON matching the requested schema, grounded strictly in provided excerpts.',
          },
          { role: 'user', content: prompt },
        ],
        options: {
          num_ctx: DEFAULT_NUM_CTX,
          num_predict: DEFAULT_NUM_PREDICT,
          temperature: DEFAULT_TEMPERATURE,
          repeat_penalty: DEFAULT_REPEAT_PENALTY,
          ...(resolvedNumGpu !== null ? { num_gpu: resolvedNumGpu } : {}),
        },
      }),
    });
    if (!res.ok) {
      const errBody = redactSecrets((await res.text().catch(() => '')).slice(0, 300));
      throw new Error(`Ollama HTTP ${res.status}${errBody ? `: ${errBody}` : ''}`);
    }

    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    let fullContent = '';
    let doneReason = null;
    let sawDone = false;

    const consumeEvent = (ev) => {
      if (ev?.error) throw new Error(`Ollama stream error: ${ev.error}`);
      if (typeof ev?.message?.content === 'string') fullContent += ev.message.content;
      else if (typeof ev?.response === 'string') fullContent += ev.response;
      if (ev?.done_reason) doneReason = ev.done_reason;
      if (ev?.done === true) sawDone = true;
    };

    if (!res.body || (contentType.includes('application/json') && !contentType.includes('ndjson'))) {
      const rawBody = await res.text();
      sawFirstChunk = true;
      clearTimeout(firstTimer);
      for (const line of rawBody.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        consumeEvent(JSON.parse(t));
      }
    } else {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!sawFirstChunk) {
          sawFirstChunk = true;
          clearTimeout(firstTimer);
        }
        resetIdleTimer();
        buf += decoder.decode(value, { stream: true });
        let nlIdx;
        while ((nlIdx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nlIdx).trim();
          buf = buf.slice(nlIdx + 1);
          if (!line) continue;
          consumeEvent(JSON.parse(line));
        }
      }
      buf += decoder.decode();
      const tail = buf.trim();
      if (tail) {
        consumeEvent(JSON.parse(tail));
      }
    }

    if (!sawDone) {
      throw new Error('Ollama stream ended unexpectedly before done=true');
    }

    const cleaned = fullContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (!cleaned) {
      throw new Error(
        doneReason === 'length'
          ? 'Ollama hit num_predict limit before producing JSON content'
          : 'Ollama returned an empty CONTEXT_BRIEFING'
      );
    }
    return cleaned;
  } catch (err) {
    if (err?.name === 'AbortError' && timedOutReason) {
      throw new Error(timedOutReason);
    }
    throw err;
  } finally {
    unlinkOuter();
    clearTimeout(firstTimer);
    if (idleTimer) clearTimeout(idleTimer);
  }
}

async function runWithChunkRetry(fn, maxRetries, signal, onAttempt = null) {
  let lastErr = null;
  const maxAttempts = 1 + maxRetries;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      const err = new Error('Enrichment cancelled');
      err.name = 'AbortError';
      throw err;
    }
    if (typeof onAttempt === 'function') onAttempt(attempt);
    try {
      const value = await fn();
      return { value, attempts: attempt };
    } catch (err) {
      lastErr = err;
      if (signal?.aborted || err?.name === 'AbortError') throw err;
    }
  }
  throw lastErr;
}

export async function enrichTaskContext({
  cwd,
  entryFiles = [],
  docFiles = [],
  objective = '',
  host = null,
  model = null,
  maxRetries = 1,
  firstTokenTimeoutMs = DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  numGpu = null,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  onProgress = null,
  signal = null,
} = {}) {
  const targetModel = String(model || process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL).trim();
  const safeRetries = Number.isInteger(maxRetries) && maxRetries >= 0 ? Math.min(maxRetries, 1) : 1;
  let origin;
  try {
    origin = normalizeOllamaHost(host);
  } catch (err) {
    return {
      ok: false,
      status: 'ENRICHER_FAILED',
      exit_code: 128,
      action: 'ASK_USER_RETRY_OR_CANCEL',
      options: ['retry', 'cancel'],
      model: targetModel,
      host: String(host || process.env.OLLAMA_HOST || DEFAULT_OLLAMA_HOST),
      attempts: 0,
      error: redactSecrets(err?.message || String(err)),
    };
  }

  try {
    resolveNumGpu(numGpu);
  } catch (err) {
    return {
      ok: false,
      status: 'ENRICHER_INVALID_INPUT',
      exit_code: 128,
      action: 'ASK_USER_RETRY_OR_CANCEL',
      options: ['retry', 'cancel'],
      model: targetModel,
      host: origin,
      attempts: 0,
      error: redactSecrets(err?.message || String(err)),
    };
  }

  const { readItems, skipped, totalBytes } = readBoundedContextFiles(cwd, entryFiles, docFiles);
  if (readItems.length === 0) {
    return {
      ok: false,
      status: 'ENRICHER_INVALID_INPUT',
      exit_code: 128,
      action: 'ASK_USER_RETRY_OR_CANCEL',
      options: ['retry', 'cancel'],
      model: targetModel,
      host: origin,
      attempts: 0,
      skipped,
      error: 'No readable entry_files or doc_files inside cwd.',
    };
  }

  const chunks = chunkReadItems(readItems, chunkBytes);
  const allExports = extractDeterministicExports(readItems);
  const totalSteps = chunks.length > 1 ? chunks.length + 1 : 1;
  const emitProgress = (step, message) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress({ progress: step, total: totalSteps, message });
      } catch { /* ignore observer errors */ }
    }
  };

  let maxAttemptsUsed = 0;
  let totalChunkRetries = 0;
  const recordAttempt = (attempt) => {
    maxAttemptsUsed = Math.max(maxAttemptsUsed, attempt);
    if (attempt > 1) totalChunkRetries += 1;
  };
  try {
    const chunkResults = [];
    let rawFinal = '';
    for (let i = 0; i < chunks.length; i += 1) {
      emitProgress(i, `Enriching chunk ${i + 1}/${chunks.length} (${chunks[i].map((c) => c.path).join(', ')})`);
      const chunkExports = extractDeterministicExports(chunks[i]);
      const prompt = buildChunkPrompt(objective, chunks[i], i, chunks.length, skipped, chunkExports);
      const { value: rawChunk } = await runWithChunkRetry(
        () => callOllamaChatStream({
          origin,
          model: targetModel,
          prompt,
          firstTokenTimeoutMs,
          idleTimeoutMs,
          numGpu,
          signal,
        }),
        safeRetries,
        signal,
        recordAttempt
      );

      if (chunks.length === 1) {
        rawFinal = rawChunk;
      } else {
        const parsedChunk = parseStructuredBriefing(rawChunk, chunkExports);
        const src = parsedChunk.structured || { summary: parsedChunk.markdown };
        chunkResults.push({
          summary: src.summary,
          interfaces_and_dependencies: src.interfaces_and_dependencies || [],
          constraints_risks_unknowns: src.constraints_risks_unknowns || [],
          suggested_split_hints: src.suggested_split_hints || [],
        });
      }
      emitProgress(i + 1, `Completed chunk ${i + 1}/${chunks.length}`);
    }

    if (chunks.length > 1) {
      emitProgress(chunks.length, `Synthesizing ${chunks.length} chunk extracts`);
      const { value: synthRaw } = await runWithChunkRetry(
        () => callOllamaChatStream({
          origin,
          model: targetModel,
          prompt: buildSynthesisPrompt(objective, chunkResults),
          firstTokenTimeoutMs,
          idleTimeoutMs,
          numGpu,
          signal,
        }),
        safeRetries,
        signal,
        recordAttempt
      );
      rawFinal = synthRaw;
      emitProgress(totalSteps, 'Synthesis complete');
    }

    const { structured, markdown } = parseStructuredBriefing(rawFinal, allExports);
    return {
      ok: true,
      status: 'OK',
      exit_code: 0,
      model: targetModel,
      host: origin,
      attempts: maxAttemptsUsed,
      chunk_retries: totalChunkRetries,
      chunks: chunks.length,
      bytes_read: totalBytes,
      keep_alive: DEFAULT_KEEP_ALIVE,
      files_read: readItems.map((it) => ({ role: it.role, path: it.path, bytes: it.bytes, truncated: it.truncated })),
      skipped,
      structured,
      briefing: markdown,
    };
  } catch (err) {
    const cancelled = Boolean(signal?.aborted || err?.name === 'AbortError');
    return {
      ok: false,
      status: cancelled ? 'ENRICHER_CANCELLED' : 'ENRICHER_FAILED',
      exit_code: 128,
      action: 'ASK_USER_RETRY_OR_CANCEL',
      options: ['retry', 'cancel'],
      model: targetModel,
      host: origin,
      attempts: maxAttemptsUsed,
      chunk_retries: totalChunkRetries,
      chunks: chunks.length,
      files_read: readItems.map((it) => ({ role: it.role, path: it.path })),
      skipped,
      error: redactSecrets(err?.message || String(err) || 'Ollama context enricher failed after retry.'),
    };
  }
}

function sendRpc(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function validateStringPathArray(val, fieldName) {
  if (!Array.isArray(val)) return { ok: false, error: `${fieldName} must be a string array` };
  const out = [];
  for (let i = 0; i < val.length; i += 1) {
    const item = val[i];
    if (typeof item !== 'string' || !item.trim() || item.includes('\0')) {
      return { ok: false, error: `${fieldName}[${i}] must be a non-empty string without null bytes` };
    }
    out.push(item.trim());
  }
  return { ok: true, items: out };
}

function validateEnrichArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'Arguments must be an object' };
  }
  if (args.cwd !== undefined && (typeof args.cwd !== 'string' || args.cwd.includes('\0'))) {
    return { ok: false, error: 'cwd must be a string without null bytes' };
  }
  const cwdRaw = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd();
  const cwd = path.resolve(cwdRaw);
  try {
    const stat = fs.statSync(cwd);
    if (!stat.isDirectory()) {
      return { ok: false, error: `cwd is not a directory: ${cwdRaw}` };
    }
  } catch {
    return { ok: false, error: `cwd does not exist: ${cwdRaw}` };
  }

  const entryCheck = validateStringPathArray(args.entry_files, 'entry_files');
  if (!entryCheck.ok) return entryCheck;
  const docCheck = args.doc_files === undefined
    ? { ok: true, items: [] }
    : validateStringPathArray(args.doc_files, 'doc_files');
  if (!docCheck.ok) return docCheck;

  if (entryCheck.items.length === 0 && docCheck.items.length === 0) {
    return { ok: false, error: 'Provide at least one path in entry_files or doc_files' };
  }
  if (args.objective !== undefined && typeof args.objective !== 'string') {
    return { ok: false, error: 'objective must be a string' };
  }
  const objective = typeof args.objective === 'string' ? args.objective : '';
  return { ok: true, cwd, entryFiles: entryCheck.items, docFiles: docCheck.items, objective };
}

function startMcpServer() {
  const TOOL_DEF = {
    name: 'enrich_task_context',
    title: 'Enrich Task Context (qwen3:4b-instruct)',
    description: 'Read entry_files and doc_files in chunks inside cwd and stream local Ollama (qwen3:4b-instruct Q4_K_M, think=false, num_ctx=6144, num_predict=1024, num_gpu=34, 4-field JSON schema, keep_alive=10m) to return a read-only CONTEXT_BRIEFING for Phase 1A enrichment only (never replaces direct reading of relevant source files). Emits MCP progress notifications per chunk. Retries failed chunks once, then returns exit_code 128 prompting user retry/cancel.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Repository root directory (defaults to server cwd).' },
        entry_files: { type: 'array', items: { type: 'string' }, description: 'Relative entry-point source file paths inside cwd.' },
        doc_files: { type: 'array', items: { type: 'string' }, description: 'Optional relative documentation/spec file paths inside cwd.' },
        objective: { type: 'string', description: 'Optional concise task objective.' },
      },
      required: ['entry_files'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  };

  const activeControllers = new Map();
  let toolQueue = Promise.resolve();
  let closed = false;

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('close', () => {
    closed = true;
    for (const ac of activeControllers.values()) {
      ac.abort(new Error('MCP stdin closed'));
    }
    activeControllers.clear();
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      sendRpc({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const { id, method, params } = msg;
    if (method === 'notifications/cancelled') {
      const reqId = params?.requestId;
      if (reqId !== undefined && reqId !== null) {
        const key = String(reqId);
        const ac = activeControllers.get(key);
        if (ac) ac.abort(new Error(String(params?.reason || 'Cancelled by client')));
      }
      return;
    }
    if (method === 'notifications/initialized' || id === undefined) return;

    try {
      if (method === 'initialize') {
        sendRpc({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'opencode-duo-context-enricher', version: '3.6.0' },
          },
        });
        return;
      }
      if (method === 'ping') {
        sendRpc({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'tools/list') {
        sendRpc({ jsonrpc: '2.0', id, result: { tools: [TOOL_DEF] } });
        return;
      }
      if (method === 'tools/call') {
        if (params?.name !== 'enrich_task_context') {
          sendRpc({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
          return;
        }
        const check = validateEnrichArgs(params?.arguments);
        if (!check.ok) {
          sendRpc({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: check.error }],
            },
          });
          return;
        }

        const key = String(id);
        const callAc = new AbortController();
        activeControllers.set(key, callAc);

        // Serialize concurrent tools/call invocations so local Ollama isn't overloaded.
        toolQueue = toolQueue.then(async () => {
          try {
            if (closed || callAc.signal.aborted) return;
            const progressToken = params?._meta?.progressToken;
            const onProgress = progressToken !== undefined
              ? ({ progress, total, message }) => {
                  if (closed || callAc.signal.aborted) return;
                  sendRpc({
                    jsonrpc: '2.0',
                    method: 'notifications/progress',
                    params: { progressToken, progress, total, message },
                  });
                }
              : null;
            const res = await enrichTaskContext({
              cwd: check.cwd,
              entryFiles: check.entryFiles,
              docFiles: check.docFiles,
              objective: check.objective,
              maxRetries: 1,
              onProgress,
              signal: callAc.signal,
            });
            if (closed || callAc.signal.aborted) return;
            sendRpc({
              jsonrpc: '2.0',
              id,
              result: {
                isError: !res.ok,
                content: [{ type: 'text', text: res.ok ? res.briefing : JSON.stringify(res, null, 2) }],
                structuredContent: res,
              },
            });
          } catch (err) {
            if (closed || callAc.signal.aborted) return;
            sendRpc({
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: redactSecrets(err?.message || String(err)) },
            });
          } finally {
            activeControllers.delete(key);
          }
        });
        return;
      }
      sendRpc({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      sendRpc({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: redactSecrets(err?.message || String(err)) },
      });
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  startMcpServer();
}
