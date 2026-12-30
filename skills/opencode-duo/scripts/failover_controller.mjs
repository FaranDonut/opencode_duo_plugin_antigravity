/**
 * failover_controller.mjs — Deterministic conditional failover controller for opencode-duo.
 * Strictly separates operational failures (eligible for bounded retry / fallback) from
 * quality/test/scope/user failures (never trigger model switching). Zero runtime dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_PRIMARY_MODEL = 'opencode/deepseek-v4.1-flash-free';
export const DEFAULT_FALLBACK_MODEL = 'opencode/muse-ember-1.1-free';

export const FAILOVER_STATES = Object.freeze({
  PRIMARY_ACTIVE: 'PRIMARY_ACTIVE',
  PRIMARY_RETRY: 'PRIMARY_RETRY',
  FAILOVER_CHECKPOINT: 'FAILOVER_CHECKPOINT',
  FALLBACK_ACTIVE: 'FALLBACK_ACTIVE',
  RECOVERY_COMPLETE: 'RECOVERY_COMPLETE',
  STOP_ESCALATION: 'STOP_ESCALATION',
});

const DEFAULT_RETRY_DELAY_MS = 3000;
const MIN_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 15000;

export function createInitialFailoverState(primaryModel, fallbackModel, gitCheckpointAvailable = true) {
  return {
    state: FAILOVER_STATES.PRIMARY_ACTIVE,
    primary_model: primaryModel || DEFAULT_PRIMARY_MODEL,
    fallback_model: fallbackModel || null,
    active_model: primaryModel || DEFAULT_PRIMARY_MODEL,
    primary_status: 'ACTIVE',
    fallback_status: fallbackModel ? 'STANDBY' : 'DISABLED',
    retry_count: 0,
    failover_count: 0,
    last_category: null,
    last_reason: null,
    last_switch_at: null,
    recovery_file: null,
    git_checkpoint_available: Boolean(gitCheckpointAvailable),
  };
}

export function extractRawRetryAfterMs(text) {
  const hay = String(text || '');

  const jsonMsMatch = hay.match(/(?:\\?["'])?(?:retryAfterMs|retry_after_ms)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?(\d+(?:\.\d+)?)(?:\\?["'])?\b/i);
  if (jsonMsMatch) {
    const val = Number(jsonMsMatch[1]);
    if (Number.isFinite(val) && val >= 0) return Math.round(val);
  }

  const httpDateMatch = hay.match(/(?:\\?["'])?retry[-_\s]*after(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?([A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT)(?:\\?["'])?/i);
  if (httpDateMatch) {
    const targetMs = Date.parse(httpDateMatch[1]);
    if (Number.isFinite(targetMs)) {
      return Math.max(0, Math.round(targetMs - Date.now()));
    }
  }

  const msMatch = hay.match(/(?:\\?["'])?retry[-_\s]*(?:after|in)(?:\\?["'])?\s*[:=\s]+\s*(?:\\?["'])?(\d+(?:\.\d+)?)\s*(?:ms|msec|msecs|millisecond|milliseconds)\b/i);
  if (msMatch) {
    return Math.max(0, Math.round(Number(msMatch[1])));
  }

  const hrMatch = hay.match(/(?:\\?["'])?retry[-_\s]*(?:after|in)(?:\\?["'])?\s*[:=\s]+\s*(?:\\?["'])?(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/i);
  if (hrMatch) {
    return Math.max(0, Math.round(Number(hrMatch[1]) * 60 * 60 * 1000));
  }

  const minMatch = hay.match(/(?:\\?["'])?retry[-_\s]*(?:after|in)(?:\\?["'])?\s*[:=\s]+\s*(?:\\?["'])?(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)\b/i);
  if (minMatch) {
    return Math.max(0, Math.round(Number(minMatch[1]) * 60 * 1000));
  }

  const secMatch = hay.match(/(?:\\?["'])?retry[-_\s]*(?:after|in)(?:\\?["'])?\s*[:=\s]+\s*(?:\\?["'])?(\d+(?:\.\d+)?)(?:\s*(?:s|sec|secs|second|seconds)\b|(?:\\?["'])?(?![A-Za-z]))/i);
  if (secMatch) {
    return Math.max(0, Math.round(Number(secMatch[1]) * 1000));
  }

  return null;
}

export function extractRetryAfterMs(text, defaultDelayMs = DEFAULT_RETRY_DELAY_MS, maxDelayMs = MAX_RETRY_DELAY_MS) {
  const safeDefault = Number.isFinite(defaultDelayMs) && defaultDelayMs >= 0 ? defaultDelayMs : DEFAULT_RETRY_DELAY_MS;
  const upper = Number.isFinite(maxDelayMs) && maxDelayMs >= 0 ? maxDelayMs : MAX_RETRY_DELAY_MS;
  const lower = Math.min(MIN_RETRY_DELAY_MS, upper);
  const rawMs = extractRawRetryAfterMs(text);
  if (rawMs === null) return safeDefault;
  return Math.min(upper, Math.max(lower, Math.round(rawMs)));
}

const SHARED_FREE_QUOTA_RE = /FreeUsageLimitError|provider\.free-limit|Free usage limit reached/i;

export function isSharedFreeQuotaError(text) {
  return SHARED_FREE_QUOTA_RE.test(String(text || ''));
}

export function formatLocalResetClock(delayMs) {
  const target = new Date(Date.now() + Math.max(0, Number(delayMs) || 0));
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function extractNonTextStdoutTail(stdout) {
  const raw = String(stdout || '');
  if (!raw) return '';
  const errorEvents = [];
  const kept = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev.type === 'error' || ev.error) {
        errorEvents.push(trimmed);
        continue;
      }
      if (ev.type === 'text' || ev.type === 'message') continue;
      if (ev.type === 'tool_use' || ev.type === 'tool_result') continue;
      kept.push(trimmed);
    } catch {
      kept.push(trimmed);
    }
  }
  const errText = errorEvents.join('\n').slice(0, 2000);
  const tailBudget = Math.max(0, 4000 - (errText ? errText.length + 1 : 0));
  const tailText = tailBudget > 0 ? kept.join('\n').slice(-tailBudget) : '';
  return [errText, tailText].filter(Boolean).join('\n');
}

function didRecoverAfterError(stdout) {
  let lastErrIdx = -1;
  let lastCompletionIdx = -1;
  let idx = 0;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev.type === 'error' || ev.error) {
        lastErrIdx = idx;
      } else if (
        (ev.type === 'text' && ev.part?.text && String(ev.part.text).trim()) ||
        (ev.type === 'message' && typeof ev.content === 'string' && ev.content.trim()) ||
        ev.type === 'done' ||
        ev.type === 'step_finish'
      ) {
        lastCompletionIdx = idx;
      }
      idx += 1;
    } catch {
      // Ignore non-JSON lines
    }
  }
  return lastErrIdx >= 0 && lastCompletionIdx > lastErrIdx;
}

const HTTP_STATUS_PREFIX = '(?:HTTP(?:/\\d(?:\\.\\d)?)?\\s*|["\']?status(?:Code|_code)?["\']?\\s*[:=]\\s*)';
const STRICT_RATE_LIMIT_RE = new RegExp(
  `FreeUsageLimitError|provider\\.free-limit|Free usage limit reached|too many requests|${HTTP_STATUS_PREFIX}429\\b|\\b429\\s+Too Many Requests\\b`,
  'i'
);
const LOOSE_RATE_LIMIT_RE = /rate[_\s-]?limit|quota exceeded/i;
const CONTEXT_OVERFLOW_RE = new RegExp(
  `context[_\\s-]*(?:length|window|limit)[_\\s-]*exceeded|maximum context length|prompt is too long|token[_\\s-]*limit[_\\s-]*exceeded|input too long|request too large|payload too large|${HTTP_STATUS_PREFIX}413\\b|\\b413\\s+Payload Too Large\\b`,
  'i'
);
const MODEL_UNAVAILABLE_RE = new RegExp(
  `model[_\\s-]*(?:not[_\\s-]*found|unavailable|does not exist)|unknown model|no such model|unsupported model|${HTTP_STATUS_PREFIX}404\\b|\\b404\\s+Not Found\\b`,
  'i'
);
const GLOBAL_AUTH_RE = /all providers failed auth|global authentication failed|opencode login required|not authenticated with opencode|missing opencode auth token|no authenticated provider/i;
const AUTH_ERROR_RE = new RegExp(
  `incorrect\\s+api\\s+key|invalid[_\\s-]*api[_\\s-]*key|missing[_\\s-]*api[_\\s-]*key|api[_\\s-]*key\\s+(?:is\\s+)?(?:invalid|missing|expired|incorrect)|authentication[_\\s-]*failed|credential[s]?[_\\s-]*(?:error|invalid|missing)|provider[^\\n]{0,40}\\b(?:unauthorized|forbidden)\\b|${HTTP_STATUS_PREFIX}40[13]\\b|\\b401\\s+Unauthorized\\b|\\b403\\s+Forbidden\\b`,
  'i'
);
const TEST_OUTPUT_LINE_RE = /^\s*(?:(?:FAIL|PASS|AssertionError|Expected|Received)\b|(?:✓|✗|×)(?:\s|$)|expect\(|assert\.)|\b(?:tests?|assertions?)\s+(?:passed|failed)\b/i;

function stripTestRunnerLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !TEST_OUTPUT_LINE_RE.test(line))
    .join('\n');
}

function parseCostCandidate(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  if (typeof val === 'string') {
    const t = val.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

export function extractUsageCostUsd(rawJsonl) {
  let costUsd = 0;
  let hasUsageCost = false;
  for (const line of String(rawJsonl || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed);
      const candidates = [ev.cost_usd, ev.cost, ev.usage?.cost_usd, ev.usage?.cost, ev.part?.cost];
      for (const val of candidates) {
        const parsed = parseCostCandidate(val);
        if (parsed !== null) {
          costUsd += parsed;
          hasUsageCost = true;
          break;
        }
      }
    } catch {
      // Ignore non-JSON lines
    }
  }
  return { costUsd: Number(costUsd.toFixed(6)), hasUsageCost };
}
const SERVER_ERROR_RE = new RegExp(
  `${HTTP_STATUS_PREFIX}(?:50[0234]|52[0249])\\b|\\b(?:50[0234]|52[0249])\\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout|Overloaded|Web Server Returned an Unknown Error|Connection Timed Out|A Timeout Occurred)\\b|internal server error|bad gateway|service unavailable|gateway timeout|overloaded(?:_error)?|temporarily unavailable`,
  'i'
);
const NETWORK_ERROR_RE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_[A-Z_]+|ERR_TLS_[A-Z_]+|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|TLS handshake|SSL error|socket hang up|fetch failed|network error|connection reset|connection closed|connection terminated/i;
const LOCAL_ENV_RE = /\bENOENT\b|\bEACCES\b|\bEPERM\b|command not found|is not recognized as an internal or external command/i;

const SECRET_KEY_SUFFIX = '(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|authorization|password|passwd|secret|credential|token)';
const ENV_SECRET_KEY = `[A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|TOKEN|PASSWORD|PASSWD|SECRET|CREDENTIAL)[A-Z0-9_]*`;
const QUOTED_JSON_SECRET_RE = new RegExp(
  `(\\\\*["'])([A-Za-z0-9_]*${SECRET_KEY_SUFFIX}|${ENV_SECRET_KEY})\\1(\\s*[:=]\\s*)(\\\\*["'])(?!<REDACTED>)(?:(?!\\4)(?:\\\\.|[^\\r\\n])){4,}\\4`,
  'gi'
);
const UNQUOTED_KEY_QUOTED_VAL_RE = new RegExp(
  `\\b([A-Za-z0-9_]*${SECRET_KEY_SUFFIX}|${ENV_SECRET_KEY})(\\s*[:=]\\s*)(\\\\*["'])(?!<REDACTED>)(?:(?!\\3)(?:\\\\.|[^\\r\\n])){4,}\\3`,
  'gi'
);
const UNQUOTED_KV_SECRET_RE = new RegExp(
  `\\b([A-Za-z0-9_]*${SECRET_KEY_SUFFIX}|${ENV_SECRET_KEY})(\\s*[:=]\\s*)(?!\\\\*["']|<REDACTED>|(?:Bearer|Basic)\\s+<REDACTED>|(?:true|false|null|none|undefined)\\b)((?:\\\\\\\\|\\\\(?!["'])|[^\\s"',;}{\\\\]){4,})`,
  'gi'
);

export function redactSecrets(text) {
  return String(text || '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:(?!-----END [A-Z0-9 ]*PRIVATE KEY-----)[^"])*(?:-----END [A-Z0-9 ]*PRIVATE KEY-----)?/g, '<REDACTED_PRIVATE_KEY>')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1<REDACTED>:<REDACTED>@')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <REDACTED>')
    .replace(/\b([Bb][Aa][Ss][Ii][Cc])\s+(?=[A-Za-z0-9+/=]*(?:[0-9+/=]|[A-Z][a-z]|[a-z][A-Z]))[A-Za-z0-9+/]{8,}={0,2}(?=[\s"',;}\]]|$)/g, '$1 <REDACTED>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9._-]+)?\b/g, '<REDACTED>')
    .replace(/\bsk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{8,}\b/g, '<REDACTED>')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '<REDACTED>')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '<REDACTED>')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '<REDACTED>')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '<REDACTED>')
    .replace(QUOTED_JSON_SECRET_RE, '$1$2$1$3$4<REDACTED>$4')
    .replace(UNQUOTED_KEY_QUOTED_VAL_RE, '$1$2$3<REDACTED>$3')
    .replace(UNQUOTED_KV_SECRET_RE, '$1$2<REDACTED>');
}

function summarizeReason(fallback, parsedErrors, stderr) {
  const errLine = (parsedErrors && parsedErrors[0]) || String(stderr || '').trim().split(/\r?\n/).find(Boolean) || '';
  return redactSecrets(errLine ? String(errLine) : fallback).slice(0, 240);
}

export function classifyAttemptFailure({ status, timedOut, stalled = false, signal, stdout, stderr, parsedErrors = [], hasChanges = false, hasEdits = false }) {
  const errList = Array.isArray(parsedErrors) ? parsedErrors : [];
  const stderrText = String(stderr || '');

  // Stall timeout fires immediately when a model hangs with zero output activity.
  if (stalled) {
    return {
      failed: true,
      operational: true,
      category: 'STALL_TIMEOUT',
      reason: 'Execution stalled (no stdout/stderr activity)',
      maxRetries: 0,
      freshSessionOnRetry: false,
      useRetryAfter: false,
      warning: null,
    };
  }

  // Full timeout hits immediately without retry to avoid 10-15 min hangs.
  if (timedOut) {
    return {
      failed: true,
      operational: true,
      category: 'TIMEOUT',
      reason: 'Execution timed out',
      maxRetries: 0,
      freshSessionOnRetry: false,
      useRetryAfter: false,
      warning: null,
    };
  }

  if (signal === 'SIGINT' || signal === 'SIGTERM' || status === 130 || status === 143) {
    return {
      failed: true,
      operational: false,
      category: 'USER_ABORT',
      reason: `Interrupted by user/signal (${signal || `exit ${status}`})`,
      maxRetries: 0,
      freshSessionOnRetry: false,
      useRetryAfter: false,
      warning: null,
    };
  }

  // False-positive guard: when exit code is 0 and not timed out, NEVER inspect assistant stdout prose.
  if (status === 0) {
    if (errList.length === 0 || hasChanges || hasEdits || didRecoverAfterError(stdout)) {
      return {
        failed: false,
        operational: false,
        category: 'NONE',
        reason: null,
        maxRetries: 0,
        freshSessionOnRetry: false,
        useRetryAfter: false,
        warning: errList.length > 0
          ? redactSecrets(`Recovered from non-fatal error event(s): ${errList[0]}`).slice(0, 240)
          : null,
      };
    }
    const structuredHay = errList.join('\n');
    return classifyOperationalHaystack(structuredHay, errList, stderrText, status, structuredHay, structuredHay);
  }

  const strippedStderr = stripTestRunnerLines(stderrText);
  const nonTextStdoutTail = extractNonTextStdoutTail(stdout);
  const localHaystack = `${strippedStderr}\n${errList.join('\n')}`;
  const haystack = `${strippedStderr}\n${errList.join('\n')}\n${nonTextStdoutTail}`;
  return classifyOperationalHaystack(haystack, errList, stderrText, status, haystack, localHaystack);
}

function classifyOperationalHaystack(haystack, errList, stderrText, status, authHaystack = haystack, localHaystack = haystack) {
  if (GLOBAL_AUTH_RE.test(authHaystack)) {
    return {
      failed: true,
      operational: true,
      globalAuthFailure: true,
      category: 'GLOBAL_AUTH_ERROR',
      reason: summarizeReason('Global provider authentication failure — stop & escalate', errList, stderrText),
      maxRetries: 0,
      freshSessionOnRetry: false,
      useRetryAfter: false,
      warning: 'Global authentication failure — check `opencode auth`',
    };
  }
  if (status === 127) {
    return {
      failed: true,
      operational: false,
      category: 'LOCAL_ENV_ERROR',
      reason: summarizeReason(`Local environment/tool error (exit ${status})`, errList, stderrText),
      maxRetries: 0,
      freshSessionOnRetry: false,
      useRetryAfter: false,
      warning: null,
    };
  }
  if (STRICT_RATE_LIMIT_RE.test(haystack)) {
    const rawRetryAfterMs = extractRawRetryAfterMs(haystack);
    if (isSharedFreeQuotaError(haystack) && Number.isFinite(rawRetryAfterMs) && rawRetryAfterMs > 60_000) {
      const waitMin = Math.max(1, Math.round(rawRetryAfterMs / 60_000));
      const resetClock = formatLocalResetClock(rawRetryAfterMs);
      const resetAt = new Date(Date.now() + rawRetryAfterMs).toISOString();
      return {
        failed: true,
        operational: true,
        freeQuotaExhausted: true,
        rawRetryAfterMs,
        resetAt,
        category: 'FREE_QUOTA_EXHAUSTED',
        reason: `Shared OpenCode free quota exhausted (retry after ~${waitMin}m, est. reset ${resetClock} local). Connect a provider, subscribe to OpenCode Go, or wait for reset.`,
        maxRetries: 0,
        freshSessionOnRetry: false,
        useRetryAfter: false,
        warning: `Shared free quota exhausted — est. reset ${resetClock} local`,
      };
    }
    return {
      failed: true,
      operational: true,
      category: 'RATE_LIMIT',
      reason: summarizeReason('HTTP 429 / rate limit exceeded', errList, stderrText),
      maxRetries: 1,
      freshSessionOnRetry: false,
      useRetryAfter: true,
      warning: null,
    };
  }
  // Check local env failures before loose substring matches like "rate_limit" in file paths.
  if (status !== 0 && LOCAL_ENV_RE.test(localHaystack)) {
    return {
      failed: true,
      operational: false,
      category: 'LOCAL_ENV_ERROR',
      reason: summarizeReason(`Local environment/tool error (exit ${status})`, errList, stderrText),
      maxRetries: 0,
      freshSessionOnRetry: false,
      useRetryAfter: false,
      warning: null,
    };
  }
  if (LOOSE_RATE_LIMIT_RE.test(haystack)) {
    return {
      failed: true,
      operational: true,
      category: 'RATE_LIMIT',
      reason: summarizeReason('HTTP 429 / rate limit exceeded', errList, stderrText),
      maxRetries: 1,
      freshSessionOnRetry: false,
      useRetryAfter: true,
      warning: null,
    };
  }
  if (CONTEXT_OVERFLOW_RE.test(haystack)) {
    return {
      failed: true,
      operational: true,
      category: 'CONTEXT_OVERFLOW',
      reason: summarizeReason('Context window / token limit exceeded', errList, stderrText),
      maxRetries: 1,
      freshSessionOnRetry: true,
      useRetryAfter: false,
      warning: null,
    };
  }
  if (MODEL_UNAVAILABLE_RE.test(haystack)) {
    return {
      failed: true,
      operational: true,
      category: 'MODEL_UNAVAILABLE',
      reason: summarizeReason('Primary model unavailable / HTTP 404', errList, stderrText),
      maxRetries: 0,
      freshSessionOnRetry: false,
      useRetryAfter: false,
      warning: 'Primary model unavailable / 404 — check OpenCode model config',
    };
  }
  if (AUTH_ERROR_RE.test(authHaystack)) {
    return {
      failed: true,
      operational: true,
      globalAuthFailure: false,
      category: 'AUTH_ERROR',
      reason: summarizeReason('Primary provider authentication/API key error', errList, stderrText),
      maxRetries: 0,
      freshSessionOnRetry: false,
      useRetryAfter: false,
      warning: 'Primary provider authentication/API key error',
    };
  }
  if (SERVER_ERROR_RE.test(haystack)) {
    return {
      failed: true,
      operational: true,
      category: 'SERVER_ERROR',
      reason: summarizeReason('Upstream server error (HTTP 5xx)', errList, stderrText),
      maxRetries: 1,
      freshSessionOnRetry: false,
      useRetryAfter: false,
      warning: null,
    };
  }
  if (NETWORK_ERROR_RE.test(haystack)) {
    return {
      failed: true,
      operational: true,
      category: 'NETWORK_ERROR',
      reason: summarizeReason('Network/connection error', errList, stderrText),
      maxRetries: 1,
      freshSessionOnRetry: false,
      useRetryAfter: false,
      warning: null,
    };
  }

  return {
    failed: true,
    operational: false,
    category: 'NON_OPERATIONAL',
    reason: summarizeReason(`Non-operational failure (exit ${status})`, errList, stderrText),
    maxRetries: 0,
    freshSessionOnRetry: false,
    useRetryAfter: false,
    warning: null,
  };
}

export function isSessionResumeError(stdout, stderr, parsedErrors = []) {
  const hay = `${stripTestRunnerLines(stderr)}\n${(parsedErrors || []).join('\n')}\n${extractNonTextStdoutTail(stdout)}`;
  return /(?:session(?:[_\s-]?(?:id|file))?\s*(?:is\s+)?not\s+found|no\s+such\s+session|unknown\s+session|invalid\s+session(?:[_\s-]?id)?|incompatible\s+session|cannot\s+resume\s+session|session\s+(?:belongs\s+to|was\s+created\s+with)\s+(?:a\s+)?different\s+model|model\s+mismatch[^\n]{0,40}session)/i.test(hay);
}

export function validateCompletionContract({ status, timedOut, stalled = false, changedFiles = [], allowNoChange = false }) {
  if (timedOut || stalled || status !== 0) {
    return { complete: false, reason: 'PROCESS_NOT_CLEAN' };
  }
  if (!allowNoChange && (!Array.isArray(changedFiles) || changedFiles.length === 0)) {
    return { complete: false, reason: 'PROSE_ONLY_NO_CHANGES' };
  }
  return { complete: true, reason: null };
}

export function extractExecProgress(rawJsonl) {
  let sessionId = null;
  let lastText = '';
  const errors = [];
  const recentTools = [];
  let lastTestOutput = null;

  for (const line of String(rawJsonl || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed);
      const sid = ev.sessionID || ev.session_id || ev.part?.sessionID || ev.part?.session_id || ev.session?.id;
      if (sid && typeof sid === 'string') sessionId = sid;

      if (ev.type === 'text' && ev.part?.text) {
        lastText = String(ev.part.text);
      } else if (typeof ev.text === 'string' && ev.text.trim()) {
        lastText = ev.text;
      } else if (ev.type === 'message' && typeof ev.content === 'string') {
        lastText = ev.content;
      }

      if (ev.type === 'tool_use' && ev.part) {
        const toolName = String(ev.part.tool || ev.part.name || 'tool');
        const st = String(ev.part.state?.status || ev.part.status || 'unknown');
        const inputObj = ev.part.state?.input || ev.part.input || {};
        const cmdStr = typeof inputObj.command === 'string' ? inputObj.command : '';
        const targetPath = typeof inputObj.path === 'string'
          ? inputObj.path
          : (typeof inputObj.filePath === 'string' ? inputObj.filePath : '');
        const summary = cmdStr
          ? cmdStr.slice(0, 120)
          : (targetPath ? targetPath.slice(0, 120) : String(ev.part.state?.title || '').slice(0, 120));

        recentTools.push({ tool: toolName, status: st, summary });
        if (recentTools.length > 8) recentTools.shift();

        if (cmdStr && /\b(test|pytest|vitest|jest|ruff|npm\s+test|node\s+--test)\b/i.test(cmdStr)) {
          const outText = String(ev.part.state?.output || ev.part.state?.metadata?.output || '').trim();
          lastTestOutput = {
            command: cmdStr.slice(0, 160),
            status: st,
            output: outText.slice(-500),
          };
        }
      }

      if (ev.type === 'error' || ev.error) {
        errors.push(typeof ev.error === 'string' ? ev.error : JSON.stringify(ev.error || ev));
      }
    } catch {
      // Ignore non-JSON banner lines
    }
  }

  return {
    sessionId,
    lastText: lastText.slice(0, 1200),
    errors,
    recentTools,
    lastTestOutput,
  };
}

export function buildRecoveryMarkdown({
  taskId,
  agentId = null,
  iteration,
  primaryModel,
  fallbackModel,
  failureCategory,
  failureReason,
  retryCount,
  sessionId,
  worktreeDir = null,
  branch = null,
  editableFiles = [],
  frozenFiles = [],
  handoffPath,
  specPath,
  ownershipPath = null,
  interfacesPath = null,
  peerContextPath = null,
  gitStatusShort,
  gitDiffStat,
  changedFiles = [],
  newFiles = [],
  deletedFiles = [],
  progress = {},
}) {
  const iterStr = String(iteration).padStart(2, '0');
  const now = new Date().toISOString();
  const lines = [
    `# Recovery Checkpoint: ${taskId}${agentId ? ` / ${agentId}` : ''} — Iteration ${iterStr}`,
    '',
    '## Failover Summary',
    `- **Timestamp:** \`${now}\``,
    ...(agentId ? [`- **Agent ID:** \`${agentId}\` *(same lane, same ownership)*`] : []),
    `- **Previous Model:** \`${primaryModel}\``,
    `- **Next / Fallback Model:** \`${fallbackModel}\``,
    `- **Failure Category:** \`${failureCategory}\``,
    `- **Failure Reason:** ${failureReason || failureCategory}`,
    `- **Retries Performed on Previous Model:** \`${retryCount}\``,
    `- **Previous Session ID:** \`${sessionId || 'none'}\``,
    ...(worktreeDir ? [`- **Worktree:** \`${worktreeDir}\``] : []),
    ...(branch ? [`- **Branch:** \`${branch}\``] : []),
    '',
    '## Reference Artifacts (Context Rehydration)',
    `- **Spec:** \`${specPath}\``,
    `- **Handoff:** \`${handoffPath}\``,
    ...(ownershipPath ? [`- **Ownership Manifest (Immutable):** \`${ownershipPath}\``] : []),
    ...(interfacesPath ? [`- **Shared Interfaces:** \`${interfacesPath}\``] : []),
    ...(peerContextPath ? [`- **Peer Agent Read-Only Context:** \`${peerContextPath}\``] : []),
    '',
  ];

  if (Array.isArray(editableFiles) && editableFiles.length > 0) {
    lines.push('## Immutable File Ownership (DO NOT CHANGE)');
    lines.push('### Editable Allowlist (ONLY these exact files may be edited/created/deleted)');
    for (const f of editableFiles) lines.push(`- \`${f}\``);
    lines.push('');
  }

  if (Array.isArray(frozenFiles) && frozenFiles.length > 0) {
    lines.push('### Frozen Files (STRICTLY READ-ONLY)');
    for (const f of frozenFiles) lines.push(`- \`${f}\``);
    lines.push('');
  }

  lines.push('## Workspace State Before Failover');
  if (Array.isArray(changedFiles) && changedFiles.length > 0) {
    lines.push('### Modified / Changed Files');
    for (const f of changedFiles) lines.push(`- \`${f}\``);
    lines.push('');
  }
  if (Array.isArray(newFiles) && newFiles.length > 0) {
    lines.push('### New / Untracked Files');
    for (const f of newFiles) lines.push(`- \`${f}\``);
    lines.push('');
  }
  if (Array.isArray(deletedFiles) && deletedFiles.length > 0) {
    lines.push('### Deleted Files');
    for (const f of deletedFiles) lines.push(`- \`${f}\``);
    lines.push('');
  }

  lines.push('### `git status --short --untracked-files=all`');
  lines.push('```text');
  lines.push((gitStatusShort || '').trim() || '(clean working tree)');
  lines.push('```');
  lines.push('');

  lines.push('### `git diff --stat`');
  lines.push('```text');
  lines.push((gitDiffStat || '').trim() || '(no diff against foundation baseline)');
  lines.push('```');
  lines.push('');

  lines.push('## Recent Tool / Command Activity');
  const tools = Array.isArray(progress?.recentTools) ? progress.recentTools : [];
  if (tools.length === 0) {
    lines.push('- (no structured tool events captured before failure)');
  } else {
    for (const t of tools) {
      lines.push(`- \`${t.tool}\` (${t.status})${t.summary ? `: \`${t.summary}\`` : ''}`);
    }
  }
  lines.push('');

  if (progress?.lastTestOutput) {
    lines.push('## Last Self-Test Output Hint');
    lines.push(`- **Command:** \`${progress.lastTestOutput.command}\``);
    lines.push(`- **Status:** \`${progress.lastTestOutput.status}\``);
    if (progress.lastTestOutput.output) {
      lines.push('```text');
      lines.push(progress.lastTestOutput.output);
      lines.push('```');
    }
    lines.push('');
  }

  if (progress?.lastText) {
    lines.push('## Last Previous Model Message');
    lines.push(progress.lastText);
    lines.push('');
  }

  lines.push('## Mandatory Context Rehydration & Resume Instructions');
  lines.push('1. Read `spec.md`, `handoff.md`, `ownership.json` (if listed), `interfaces.md` (if listed), and peer read-only context before editing.');
  lines.push('2. Run `git status` and `git diff` in your assigned worktree to inspect ALL partial work already written.');
  lines.push('3. Identify: (a) completed work, (b) partial work, (c) remaining work, and avoid duplicating completed edits.');
  lines.push('4. **Preserve all partial edits** — NEVER run `git reset`, `git checkout --`, `git stash`, or revert prior valid changes.');
  lines.push('5. Edit **ONLY** exact files in your immutable `Editable Allowlist`. All other files (including peer files and `Frozen Files`) are strictly READ-ONLY.');
  lines.push('6. Run relevant self-tests and report concisely what was completed and test results.');
  lines.push('');

  return redactSecrets(lines.join('\n'));
}

export function appendModelSwitchLog(taskDir, entry) {
  try {
    fs.mkdirSync(taskDir, { recursive: true });
    const logPath = path.join(taskDir, 'model-switch.log');
    const ts = entry?.at || new Date().toISOString();
    const state = entry?.state || 'UNKNOWN';
    const event = entry?.event || 'EVENT';
    const from = entry?.from || '-';
    const to = entry?.to || '-';
    const cat = entry?.category || '-';
    const reason = redactSecrets(String(entry?.reason || '-')).replace(/[\r\n]+/g, ' ').slice(0, 320);
    const line = `[${ts}] state=${state} event=${event} from=${from} to=${to} category=${cat} reason=${reason}\n`;
    fs.appendFileSync(logPath, line, 'utf8');
  } catch {
    // Logging must never crash failover control.
  }
}
