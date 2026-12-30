import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

type Tone = 'idle' | 'active' | 'success' | 'warning' | 'danger';

interface LockInfo {
  exists: boolean;
  active: boolean;
  stale: boolean;
  pid: number | null;
  owner: string | null;
  started_at: string | null;
  elapsed_sec: number;
}

interface PhaseInfo {
  key: string;
  step_index: number;
  phase_code?: string;
  label: string;
  actor?: string;
  tone: Tone;
}

interface AcItem {
  id: string;
  checked: boolean;
  text: string;
  eval_status?: string | null;
  eval_evidence?: string | null;
}

interface FindingItem {
  id: string;
  severity: string;
  status: string;
  lane?: string | null;
  location: string;
  file_path: string | null;
  line: number | null;
  description: string;
  evidence: string;
  file_uri: string | null;
  file_exists?: boolean;
}

interface LogSlice {
  exists: boolean;
  content: string;
  size_bytes: number;
  truncated: boolean;
}

interface DiffFile {
  path: string;
  status: string;
  untracked: boolean;
  frozen_violation: boolean;
  file_uri: string | null;
  file_exists?: boolean;
}

interface FailoverInfo {
  state: string;
  primary_model: string | null;
  fallback_model: string | null;
  active_model: string | null;
  primary_status: string;
  fallback_status: string;
  retry_count: number;
  failover_count: number;
  last_category: string | null;
  last_reason: string | null;
  last_switch_at: string | null;
  recovery_file: string | null;
  git_checkpoint_available: boolean;
}

interface FailoverEvent {
  ts: string | null;
  agent_id: string;
  state: string;
  event: string;
  from: string | null;
  to: string | null;
  category: string | null;
  reason: string;
}

interface SnapshotWarning {
  code: string;
  scope: string;
  message: string;
  severity: 'warn' | 'error';
}

interface SwarmAgentInfo {
  agent_id: string;
  status: string;
  failover_state: string;
  primary_model: string | null;
  active_model: string | null;
  used_fallback: boolean;
  retry_count: number;
  repair_count?: number;
  failover_count: number;
  checkpoint_resets?: number;
  last_checkpoint_sha?: string | null;
  session_id: string | null;
  branch: string | null;
  worktree_dir?: string | null;
  editable_files: string[];
  batch_mode?: string;
  batch_source?: string;
  batch_plan?: Array<{ id: string; index: number; label: string; status: string; editable_files: string[] }>;
  current_batch_index?: number;
  completed_batches?: number;
  total_batches?: number;
  batch_progress_file?: string | null;
  changed_files: string[];
  frozen_violations: string[];
  ownership_violations: string[];
  last_operation: string | null;
  last_category: string | null;
  last_reason: string | null;
  last_error: string | null;
  heartbeat_at?: string | null;
  grace_extended?: boolean;
  stall_grace_extended?: boolean;
  grace_extra_sec?: number | null;
  stall_grace_sec?: number | null;
  failover_events?: FailoverEvent[];
  started_at?: string | null;
  finished_at?: string | null;
  elapsed_sec?: number | null;
  retry_after_ms?: number | null;
  reset_at?: string | null;
  recovery_file: string | null;
  lock_active: boolean;
}

interface SwarmQueueEntry {
  index: number;
  label: string;
  id: string;
  available: boolean;
  status: string;
  owner: string | null;
  last_reason: string | null;
  cooldown_until?: string | null;
  cooldown_sec?: number | null;
  cooldown_category?: string | null;
}

interface CooldownEntry {
  model: string;
  cooldown_until: string;
  remaining_sec: number | null;
  category: string | null;
}

interface SwarmInfo {
  enabled: boolean;
  lane_mode?: 'dual' | 'single';
  execution_profile?: 'full-swarm' | 'core-first';
  phase1b_core_files?: string[];
  ownership_sha256: string | null;
  ownership: Record<string, { primary_model: string; editable_files: string[] }> | null;
  workload?: {
    status?: string;
    execution_profile?: 'full-swarm' | 'core-first';
    overridden?: boolean;
    recommended_timeout_sec?: number;
    warnings?: string[];
    phase1b_core?: { file_count: number; existing_loc: number; share_pct: number };
    lanes?: Record<string, { file_count: number; existing_loc: number; share_pct: number }>;
  } | null;
  agents: SwarmAgentInfo[];
  queue: SwarmQueueEntry[];
  cooldowns?: CooldownEntry[];
  integration: null | {
    status?: string;
    passed: boolean;
    iteration?: number | null;
    integration_branch?: string;
    integrated_files?: string[];
    conflicts?: Array<{ agent_id?: string; file: string; reason: string }>;
    integration_test?: { ran: boolean; cmd: string | null; exit_code: number; passed: boolean };
    error?: string | null;
    rolled_back?: boolean;
    frozen_violations?: string[];
    ownership_violations?: string[];
  };
}

interface HistoryEntry {
  iteration?: number;
  event?: string;
  mode?: string;
  model?: string;
  by?: string | null;
  budget_note?: string | null;
  audit_rounds?: number;
  issues?: string[];
  agents?: string[];
  integrated_files?: string[];
  conflicts?: Array<{ agent_id?: string; file?: string; reason?: string }>;
  error?: string | null;
  used_fallback?: boolean;
  retry_count?: number;
  failover_state?: string;
  failover_category?: string | null;
  failover_reason?: string | null;
  recovery_file?: string | null;
  status?: string;
  decision?: string;
  cmd?: string;
  exit_code?: number;
  passed?: boolean;
  open_findings?: string[];
  frozen_violations?: string[];
  note?: string | null;
  at?: string;
}

interface BaselineCheckInfo {
  cmd: string | null;
  passed: boolean;
  exit_code: number | null;
  at: string | null;
}

interface Snapshot {
  ok: boolean;
  generated_at: string;
  mode: 'standby' | 'active';
  reason: string | null;
  workspace: string | null;
  available_workspaces: Array<{ path: string; source: string; exists: boolean; has_duo_loop: boolean }>;
  tasks: Array<{
    task_id: string;
    status: string;
    iteration: number;
    lock_active: boolean;
    updated_at: string | null;
  }>;
  selected_task_id: string | null;
  requested_task_missing?: boolean;
  warnings?: SnapshotWarning[];
  task: null | {
    task_id: string;
    state: {
      task_id: string;
      cwd: string;
      execution_mode?: string;
      model: string | null;
      fallback_model?: string | null;
      active_model?: string | null;
      max_rework: number | null;
      replan_count?: number;
      max_replan?: number;
      swarm_runs?: number;
      max_swarm_runs?: number;
      audit_rounds?: number;
      max_audit_rounds?: number;
      audit_iteration?: number;
      plan_approved?: boolean;
      strict_plan?: boolean;
      plan_verified?: boolean;
      awaiting_human_approval?: boolean;
      final_decision_owner?: string | null;
      audit_valid?: boolean;
      baseline_check?: BaselineCheckInfo | null;
      bypassed_guards?: string[];
      budget?: { max_cost_usd?: number; spent_usd?: number; accounting_mode?: string } | null;
      foundation_commit: string | null;
      foundation_tag: string | null;
      branch: string | null;
      iteration: number;
      rework_count: number;
      session_id: string | null;
      status: string;
      frozen_files: string[];
      open_findings: string[];
      last_verify: {
        iteration: number;
        cmd: string;
        exit_code: number;
        passed: boolean;
        at: string;
      } | null;
      last_error: string | null;
      updated_at: string | null;
    };
    failover: FailoverInfo;
    swarm?: SwarmInfo;
    history: HistoryEntry[];
    lock: LockInfo;
    phase: PhaseInfo;
    spec: {
      exists: boolean;
      objective: string;
      frozen_files: string[];
      editable_files: string[];
      merged_acceptance_criteria: AcItem[];
      ac_eval_source_iteration?: number | null;
      ac_parse_warning?: string | null;
      verification_commands: string[];
    };
    git: {
      is_git_repo: boolean;
      expected_branch: string | null;
      current_branch: string | null;
      branch_mismatch: boolean;
      base_commit: string | null;
      invalid_base_commit?: boolean;
      diff_stat: string;
      total_changed_files: number;
      truncated: boolean;
      files: DiffFile[];
      live_frozen_violations: string[];
    };
    iterations: Array<{ number: number; name: string }>;
    selected_iteration: number | null;
    is_historical_iteration?: boolean;
    ac_eval_source_iteration?: number | null;
    warnings?: SnapshotWarning[];
    iteration_data: {
      number: number | null;
      name: string | null;
      logs_deferred?: boolean;
      eval: {
        exists: boolean;
        diff_basis: string | null;
        verify_cmd: string | null;
        test_log: string | null;
        reviewer: string | null;
        decision_maker: string | null;
        decision: string | null;
        ac_parse_warning?: string | null;
        findings: FindingItem[];
      };
      logs: Record<string, LogSlice>;
    };
  };
}

type LogKey =
  | 'test_log'
  | 'handoff_md'
  | 'recovery_md'
  | 'model_switch_log'
  | 'integration_log'
  | 'baseline_check_log'
  | 'findings_md'
  | 'audit_report_md'
  | 'context_briefing_md'
  | 'a1_model_switch_log'
  | 'a2_model_switch_log'
  | 'a1_handoff_md'
  | 'a2_handoff_md'
  | 'a1_batch_progress_md'
  | 'a2_batch_progress_md'
  | 'a1_peer_context_md'
  | 'a2_peer_context_md'
  | 'a1_recovery_md'
  | 'a2_recovery_md'
  | 'a1_stderr'
  | 'a2_stderr'
  | 'a1_exec_report_summary'
  | 'a2_exec_report_summary'
  | 'eval_md'
  | 'exec_stderr'
  | 'exec_report_summary';

// Shared v3.6.0 status registry for lane pills, banners, and timeline events.
const STATUS_TONE_MAP: Record<string, Tone> = {
  READY: 'success',
  PASS: 'success',
  INTEGRATED: 'success',
  RUNNING: 'active',
  LOCKED: 'active',
  SWARM_RUNNING: 'active',
  INTEGRATING: 'active',
  EXECUTED: 'active',
  INITIALIZED: 'active',
  RETRYING: 'warning',
  FALLBACK_ACTIVE: 'warning',
  REPAIRING: 'warning',
  REWORK: 'warning',
  REPLAN: 'warning',
  L2: 'warning',
  COOLDOWN_TEMP: 'warning',
  SELF_TEST_FAILED: 'danger',
  SYNTAX_ERROR: 'danger',
  CROSS_LANE_IMPORT: 'danger',
  INCOMPLETE_NO_CHANGES: 'danger',
  MODEL_SWITCH_LIMIT_REACHED: 'danger',
  OWNERSHIP_VIOLATION: 'danger',
  SCOPE_VIOLATION: 'danger',
  INTEGRATION_CONFLICT: 'danger',
  INTEGRATION_TEST_FAILED: 'danger',
  INTEGRATION_ERROR: 'danger',
  NOT_READY: 'danger',
  MAX_REWORK_REACHED: 'danger',
  MAX_REPLAN_REACHED: 'danger',
  MAX_SWARM_RUNS_REACHED: 'danger',
  BUDGET_EXHAUSTED: 'danger',
  RATE_LIMITED: 'danger',
  FREE_QUOTA_EXHAUSTED: 'danger',
  TIMEOUT: 'danger',
  STALL_TIMEOUT: 'danger',
  AUDIT_ERROR: 'danger',
  EXEC_ERROR: 'danger',
  STOP_ESCALATION: 'danger',
  REJECT: 'danger',
  BASELINE_CHECK_FAILED: 'danger',
  CORE_TAKEOVER_BLOCKED: 'danger',
  GLOBAL_AUTH_ERROR: 'danger',
};

const CLOSED_FINDING_STATUSES = new Set([
  'RESOLVED',
  'FIXED',
  'CLOSED',
  'VERIFIED',
  'VERIFIED_FIXED',
  'WONTFIX',
  'WONT_FIX',
  'DISMISSED',
  'FALSE_POSITIVE',
  'DUPLICATE',
]);

const BANNER_ERROR_STATUSES = new Set(
  Object.entries(STATUS_TONE_MAP)
    .filter(([, tone]) => tone === 'danger')
    .map(([status]) => status)
);

const LOCK_OWNER_LABELS: Record<string, string> = {
  run: 'OpenCode CLI running',
  verify: 'Independent verification running',
  swarm: 'Restricted Parallel Swarm running',
  integration: 'Integration Gate running',
  'audit-check': 'Audit check running',
  'approve-plan': 'Plan approval updating state',
  'eval-update': 'Evaluation update running',
  init: 'Task initialization running',
  'cleanup-worktrees': 'Worktree cleanup running',
};

const QUEUE_STATUS_CLASS_ALLOWLIST = new Set([
  'available',
  'active',
  'cooldown-temp',
  'unavailable',
  'unavailable-hard',
]);

const SHORT_STATUS_LABELS: Record<string, string> = {
  MODEL_SWITCH_LIMIT_REACHED: 'Switch Limit',
  INTEGRATION_TEST_FAILED: 'Int. Test Fail',
  INTEGRATION_CONFLICT: 'Int. Conflict',
  INTEGRATION_ERROR: 'Int. Error',
  INCOMPLETE_NO_CHANGES: 'No Changes',
  FREE_QUOTA_EXHAUSTED: 'Quota Exhausted',
  GLOBAL_AUTH_ERROR: 'Auth Error',
  OWNERSHIP_VIOLATION: 'Ownership Viol.',
  SCOPE_VIOLATION: 'Scope Viol.',
  BASELINE_CHECK_FAILED: 'Baseline Fail',
  CORE_TAKEOVER_BLOCKED: 'Core Cap',
  MAX_REWORK_REACHED: 'Max Rework',
  MAX_REPLAN_REACHED: 'Max Replan',
  MAX_SWARM_RUNS_REACHED: 'Max Runs',
  BUDGET_EXHAUSTED: 'Budget Cap',
  CROSS_LANE_IMPORT: 'Cross-Lane Imp.',
  SELF_TEST_FAILED: 'Self-Test Fail',
  STOP_ESCALATION: 'Escalated',
  STALL_TIMEOUT: 'Stall Timeout',
  RATE_LIMITED: 'Rate Limited',
  SYNTAX_ERROR: 'Syntax Error',
  AUDIT_ERROR: 'Audit Error',
  EXEC_ERROR: 'Exec Error',
  NOT_READY: 'Not Ready',
  FALLBACK_ACTIVE: 'Fallback',
  INITIALIZED: 'Ready',
  REPAIRING: 'Repairing',
  RUNNING: 'Running',
  READY: 'READY',
  TIMEOUT: 'Timeout',
};

const TERMINAL_FAILED_LANE_STATUSES = new Set([
  'MODEL_SWITCH_LIMIT_REACHED',
  'STOP_ESCALATION',
  'TIMEOUT',
  'STALL_TIMEOUT',
  'RATE_LIMITED',
  'FREE_QUOTA_EXHAUSTED',
  'GLOBAL_AUTH_ERROR',
  'EXEC_ERROR',
  'AUDIT_ERROR',
  'SCOPE_VIOLATION',
  'OWNERSHIP_VIOLATION',
  'SELF_TEST_FAILED',
  'SYNTAX_ERROR',
  'CROSS_LANE_IMPORT',
  'INCOMPLETE_NO_CHANGES',
  'NOT_READY',
  'FAILED',
  'REJECT',
]);

const TERMINAL_LANE_STATUSES = new Set([
  ...TERMINAL_FAILED_LANE_STATUSES,
  'READY',
  'PASS',
  'DONE',
]);

function formatFriendlyStatus(raw: string | null | undefined): string {
  const norm = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!norm) return 'Unknown';
  return SHORT_STATUS_LABELS[norm] || norm.replace(/_/g, ' ');
}

function compactPath(raw: string | null | undefined, stripPrefix?: string | null): string {
  const input = String(raw || '').trim();
  if (!input) return '';
  let out = input;
  if (stripPrefix) {
    const pNorm = stripPrefix.replace(/[\\/]+$/, '');
    if (pNorm && out.toLowerCase().startsWith(pNorm.toLowerCase())) {
      out = out.slice(pNorm.length).replace(/^[\\/]+/, '');
    }
  }
  const maxLen = 58;
  if (out.length <= maxLen) return out;
  const sep = out.includes('\\') && !out.includes('/') ? '\\' : '/';
  const parts = out.split(/[\\/]+/).filter(Boolean);
  if (parts.length >= 3) {
    const tail = parts.slice(-2).join(sep);
    if (tail.length + 4 <= maxLen) return `...${sep}${tail}`;
  }
  const head = out.slice(0, 18);
  const end = out.slice(-(maxLen - 21));
  return `${head}...${end}`;
}

function makeWarningSvg(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'inline-svg');
  const p1 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p1.setAttribute('d', 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z');
  const p2 = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  p2.setAttribute('x1', '12'); p2.setAttribute('y1', '9'); p2.setAttribute('x2', '12'); p2.setAttribute('y2', '13');
  const p3 = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  p3.setAttribute('x1', '12'); p3.setAttribute('y1', '17'); p3.setAttribute('x2', '12.01'); p3.setAttribute('y2', '17');
  svg.append(p1, p2, p3);
  return svg;
}

function getStatusTone(status: string | null | undefined, usedFallback = false, lockActive = false): Tone {
  const norm = typeof status === 'string' ? status.trim().toUpperCase() : '';
  if (norm && Object.prototype.hasOwnProperty.call(STATUS_TONE_MAP, norm)) {
    const mapped = STATUS_TONE_MAP[norm];
    if (mapped === 'idle' && usedFallback) return 'warning';
    return mapped;
  }
  if (usedFallback) return 'warning';
  if (lockActive) return 'active';
  return 'idle';
}

function formatCountdown(isoTs: string | null | undefined): { text: string; expired: boolean } | null {
  if (!isoTs) return null;
  const targetMs = Date.parse(isoTs);
  if (!Number.isFinite(targetMs)) return null;
  const remSec = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
  if (remSec <= 0) return { text: 'Ready', expired: true };
  const h = Math.floor(remSec / 3600);
  const m = Math.floor((remSec % 3600) / 60);
  const s = remSec % 60;
  if (h > 0) return { text: `${h}h ${String(m).padStart(2, '0')}m`, expired: false };
  return { text: `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`, expired: false };
}

function formatLocalClock(isoTs: string): string {
  const ms = Date.parse(isoTs);
  if (!Number.isFinite(ms)) return isoTs;
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function refreshLiveCountdowns(): void {
  if (document.hidden) return;
  const nodes = document.querySelectorAll<HTMLElement>('[data-cooldown-until]');
  for (const node of nodes) {
    const iso = node.dataset.cooldownUntil || '';
    const prefix = node.dataset.cooldownPrefix || '';
    const suffix = node.dataset.cooldownSuffix || '';
    const cd = formatCountdown(iso);
    if (!cd) continue;
    node.textContent = cd.expired ? `${prefix}Ready${suffix}` : `${prefix}${cd.text}${suffix}`;
    node.classList.toggle('expired', cd.expired);
  }
}

let countdownTimer: number | null = null;
function ensureCountdownTimer(): void {
  if (countdownTimer !== null) return;
  countdownTimer = window.setInterval(() => {
    refreshLiveCountdowns();
  }, 1000);
}

function getSafeQueueStatusClass(rawStatus: unknown): { label: string; className: string } {
  const label = typeof rawStatus === 'string' && rawStatus.trim() ? rawStatus.trim().toUpperCase() : 'UNKNOWN';
  const normalized = label.toLowerCase().replace(/_/g, '-');
  const suffix = QUEUE_STATUS_CLASS_ALLOWLIST.has(normalized) ? ` status-${normalized}` : '';
  return { label, className: `queue-item${suffix}` };
}

const uiState = {
  snapshot: null as Snapshot | null,
  selectedCwd: null as string | null,
  selectedTaskId: null as string | null,
  selectedIteration: null as number | null,
  selectedStep: null as number | null,
  activeTab: 'overview' as 'overview' | 'findings' | 'logs' | 'diff',
  findingFilter: 'all' as 'all' | 'open' | 'blocking' | 'resolved',
  activeLog: 'test_log' as LogKey,
  logQuery: '',
  autoPoll: true,
  wrapLogs: true,
  inFlight: false,
  pendingRefetch: false,
  requestSeq: 0,
  latestRenderedSeq: 0,
  consecutiveErrors: 0,
  lastSuccessAt: null as string | null,
  lastErrorMsg: null as string | null,
  lastToastMsg: null as string | null,
  pollTimer: null as number | null,
  toastTimer: null as number | null,
};

const STEP_DETAILS: Record<number, string> = {
  1: 'Orchestrator Phase 1: 1A Neon High plans spec, ownership (default core-first + dual swarm), and AC in Plan Mode. 1B Helium High implements core modules (~50%, max 60%), baseline SHA, and init checks.',
  2: 'Phase 2 Restricted Parallel Swarm: A1 (DeepSeek) and A2 (Muse Ember 1.1) work in isolated worktrees with batch pacing, repair cap 3, and model switch cap 3.',
  3: 'Phase 3A Read-Only Audit: Helium XHigh verifies diff, runs test command, records F-xx evidence, and validates audit-check.',
  4: 'Orchestrator Phase 3B Decide: returns to Neon High (Plan Mode) for PASS (human approval), REWORK, REPLAN, or REJECT.',
};

const app = new App({ name: 'OpenCode Duo Monitor', version: '3.6.0' }, {});

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return 'N/A';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'N/A';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function showToast(message: string, isError = false, force = false): void {
  if (isError && !force && uiState.lastToastMsg === message) return;
  uiState.lastToastMsg = isError ? message : null;
  const bar = byId('toast-bar');
  bar.textContent = message;
  bar.classList.toggle('error', isError);
  bar.hidden = false;
  if (uiState.toastTimer) window.clearTimeout(uiState.toastTimer);
  uiState.toastTimer = window.setTimeout(() => {
    bar.hidden = true;
  }, 3200);
}

function updateSyncStatusBar(): void {
  const bar = byId('sync-status-bar');
  const text = byId('sync-status-text');
  if (uiState.consecutiveErrors <= 0) {
    bar.hidden = true;
    text.textContent = '';
    return;
  }
  const syncLabel = uiState.lastSuccessAt ? `last sync ${formatShortTime(uiState.lastSuccessAt)}` : 'no sync yet';
  const errDetail = uiState.lastErrorMsg ? ` · ${uiState.lastErrorMsg.slice(0, 80)}` : '';
  text.textContent = `Stale / offline · ${syncLabel}${errDetail}`;
  bar.hidden = false;
}

function applyHostContext(ctx: ReturnType<App['getHostContext']>): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

async function openFileInHost(uri: string | null, label: string): Promise<void> {
  if (!uri) {
    showToast(`No valid file path for ${label}.`, true);
    return;
  }
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (res?.isError) {
      showToast(`Cannot open ${label} in the side pane.`, true);
    }
  } catch {
    showToast(`This host does not support opening ${label} directly.`, true);
  }
}

function selectTab(tabName: 'overview' | 'findings' | 'logs' | 'diff', focusTab = false): void {
  uiState.activeTab = tabName;
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  for (const tab of tabs) {
    const isActive = tab.dataset.tab === tabName;
    tab.setAttribute('aria-selected', String(isActive));
    tab.tabIndex = isActive ? 0 : -1;
    if (isActive && focusTab) {
      tab.focus();
      tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
  const map: Record<string, string> = {
    overview: 'panel-overview',
    findings: 'panel-findings',
    logs: 'panel-logs',
    diff: 'panel-diff',
  };
  for (const [key, panelId] of Object.entries(map)) {
    const panel = byId(panelId);
    if (key === tabName) {
      panel.hidden = false;
      panel.removeAttribute('hidden');
      panel.tabIndex = 0;
    } else {
      panel.hidden = true;
      panel.setAttribute('hidden', '');
      panel.removeAttribute('tabindex');
    }
  }
}

function flashBtnLabel(btn: HTMLElement | null | undefined, label: string): void {
  if (!btn) return;
  const orig = btn.dataset.origLabel || btn.textContent || 'Copy';
  btn.dataset.origLabel = orig;
  btn.textContent = label;
  window.setTimeout(() => {
    btn.textContent = orig;
  }, 1500);
}

async function copyTextWithFallback(
  text: string,
  triggerBtn?: HTMLElement | null,
  sourceEl?: HTMLElement | null
): Promise<'clipboard' | 'execCommand' | 'selected' | 'empty'> {
  if (!text) {
    showToast('Nothing to copy.', false);
    return 'empty';
  }
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      flashBtnLabel(triggerBtn, 'Copied!');
      showToast('Copied to clipboard.');
      return 'clipboard';
    }
  } catch {
    // Fall through to execCommand / Selection fallback in sandboxed iframes
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.focus?.();
    ta.select?.();
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    ta.remove?.();
    if (ok) {
      flashBtnLabel(triggerBtn, 'Copied!');
      showToast('Copied to clipboard.');
      return 'execCommand';
    }
  } catch {
    // Fall through to Selection highlight
  }
  try {
    if (sourceEl && typeof document.createRange === 'function' && typeof window.getSelection === 'function') {
      const range = document.createRange();
      range.selectNodeContents(sourceEl);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      flashBtnLabel(triggerBtn, 'Selected');
      showToast('Text selected — press Ctrl+C to copy.');
      return 'selected';
    }
  } catch {
    // Ignore selection errors in restricted hosts
  }
  flashBtnLabel(triggerBtn, 'Ctrl+C');
  showToast('Clipboard blocked — select text and press Ctrl+C.', true);
  return 'selected';
}

async function pasteTextWithFallback(
  inputEl: HTMLInputElement,
  triggerBtn?: HTMLElement | null
): Promise<'clipboard' | 'manual'> {
  try {
    if (navigator?.clipboard?.readText) {
      const txt = await navigator.clipboard.readText();
      if (txt && txt.trim()) {
        inputEl.value = txt.trim();
        inputEl.focus?.();
        flashBtnLabel(triggerBtn, 'Pasted!');
        showToast('Pasted from clipboard.');
        return 'clipboard';
      }
    }
  } catch {
    // Sandbox blocked readText — fall back to manual Ctrl+V
  }
  inputEl.focus?.();
  inputEl.select?.();
  flashBtnLabel(triggerBtn, 'Ctrl+V');
  showToast('Focus ready — press Ctrl+V to paste.');
  return 'manual';
}

function syncLogPillSelection(): void {
  const logSelect = byId<HTMLSelectElement>('log-source-select');
  const selectedOpt = Array.from(logSelect.options).find((o) => o.value === uiState.activeLog);
  if (!selectedOpt || selectedOpt.disabled || selectedOpt.hidden) {
    uiState.activeLog = 'test_log';
  }
  logSelect.value = uiState.activeLog;
  const logButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#log-source-pills [data-log]'));
  for (const btn of logButtons) {
    const isActive = !btn.hidden && btn.dataset.log === uiState.activeLog;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  }
}

function renderLogViewer(): void {
  const task = uiState.snapshot?.task;
  const logViewer = byId('log-viewer');
  const logMeta = byId('log-file-meta');
  const matchMeta = byId('log-match-meta');
  if (!task) {
    logMeta.textContent = 'Ready';
    matchMeta.textContent = '';
    logViewer.textContent = '(no active task)';
    return;
  }
  const logSlice = task.iteration_data.logs[uiState.activeLog];
  const iterLabel = task.iteration_data.name || 'No iterations yet';
  if (task.iteration_data.number === null) {
    logMeta.textContent = 'No iterations yet';
    matchMeta.textContent = '';
    logViewer.textContent = '(no iterations yet)';
  } else if (task.iteration_data.logs_deferred) {
    logMeta.textContent = `${iterLabel}: loading full redacted log...`;
    matchMeta.textContent = '';
    logViewer.textContent = '(loading log contents via app-only snapshot...)';
  } else if (!logSlice || !logSlice.exists) {
    logMeta.textContent = `${iterLabel}: file not found`;
    matchMeta.textContent = '';
    logViewer.textContent = '(no output for this log source yet)';
  } else {
    const truncNote = logSlice.truncated ? ' (tail truncated)' : '';
    logMeta.textContent = `${iterLabel}: ${formatBytes(logSlice.size_bytes)}${truncNote}`;
    const raw = logSlice.content || '';
    const q = uiState.logQuery.trim().toLowerCase();
    if (!q) {
      matchMeta.textContent = '';
      logViewer.textContent = raw || '(empty file)';
    } else {
      const lines = raw.split(/\r?\n/);
      const filtered = lines.filter((ln) => ln.toLowerCase().includes(q));
      matchMeta.textContent = `${filtered.length}/${lines.length} lines`;
      logViewer.textContent = filtered.length > 0 ? filtered.join('\n') : `(no lines match "${uiState.logQuery.trim()}")`;
    }
  }
  logViewer.classList.toggle('wrap', uiState.wrapLogs);
}

function renderWorkspaceSelectors(snap: Snapshot): void {
  const wsSelect = byId<HTMLSelectElement>('workspace-select');
  wsSelect.replaceChildren();

  const items = snap.available_workspaces || [];
  if (items.length === 0 && snap.workspace) {
    const opt = el('option', undefined, snap.workspace);
    opt.value = snap.workspace;
    wsSelect.append(opt);
  } else if (items.length === 0) {
    const opt = el('option', undefined, '(no workspace yet)');
    opt.value = '';
    wsSelect.append(opt);
  } else {
    for (const item of items) {
      const shortName = item.path.split(/[\\/]/).filter(Boolean).slice(-2).join('/') || item.path;
      const suffix = item.has_duo_loop ? ' · .duo-loop' : '';
      const opt = el('option', undefined, `${shortName}${suffix}`);
      opt.value = item.path;
      opt.title = item.path;
      if (snap.workspace && item.path.toLowerCase() === snap.workspace.toLowerCase()) {
        opt.selected = true;
      }
      wsSelect.append(opt);
    }
  }

  const taskWrap = byId('task-select-wrap');
  const taskSelect = byId<HTMLSelectElement>('task-select');
  if (snap.tasks.length > 0) {
    taskWrap.hidden = false;
    taskSelect.replaceChildren();
    for (const t of snap.tasks) {
      const lockMark = t.lock_active ? '● ' : '';
      const opt = el('option', undefined, `${lockMark}${t.task_id} · ${t.status}`);
      opt.value = t.task_id;
      if (t.task_id === snap.selected_task_id) opt.selected = true;
      taskSelect.append(opt);
    }
  } else {
    taskWrap.hidden = true;
    taskSelect.replaceChildren();
  }
}

function appendKv(container: HTMLElement, key: string, value: string, valueClass?: string, copyValue?: string): void {
  container.append(el('dt', undefined, key));
  if (copyValue) {
    const dd = el('dd', valueClass);
    const wrap = el('span', 'kv-copy-wrap');
    const valSpan = el('span', undefined, value);
    const copyBtn = el('button', 'kv-copy-btn', 'Copy');
    copyBtn.type = 'button';
    copyBtn.title = `Copy ${key}`;
    copyBtn.setAttribute('aria-label', `Copy ${key}`);
    copyBtn.addEventListener('click', () => {
      void copyTextWithFallback(copyValue, copyBtn, valSpan);
    });
    wrap.append(valSpan, copyBtn);
    dd.append(wrap);
    container.append(dd);
  } else {
    container.append(el('dd', valueClass, value));
  }
}

function renderIterPills(containerId: string, iterations: Array<{ number: number; name: string }>, selected: number | null): void {
  const wrap = byId(containerId);
  wrap.replaceChildren();
  if (iterations.length === 0) {
    wrap.append(el('span', 'meta-muted', selected === null ? 'No iterations yet' : `iter-${String(selected).padStart(2, '0')}`));
    return;
  }
  for (const it of iterations) {
    const isActive = selected !== null && it.number === selected;
    const btn = el('button', `seg-pill${isActive ? ' active' : ''}`, it.name);
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(isActive));
    btn.addEventListener('click', () => {
      if (uiState.selectedIteration === it.number) return;
      uiState.selectedIteration = it.number;
      uiState.requestSeq += 1;
      void fetchSnapshot();
    });
    wrap.append(btn);
  }
}

function renderActive(snap: Snapshot): void {
  const task = snap.task!;
  const st = task.state;
  const git = task.git;
  const sw = task.swarm;
  const isSwarm = Boolean(sw?.enabled);
  const isSingleLane = sw?.lane_mode === 'single';

  const dot = byId('status-dot');
  dot.className = `status-dot tone-${task.phase.tone}${task.lock.active ? ' pulsing' : ''}`;

  const phaseBadge = byId('phase-badge');
  phaseBadge.className = `phase-badge tone-${task.phase.tone}`;
  phaseBadge.textContent = task.phase.label;
  phaseBadge.title = task.phase.actor || task.phase.label;

  const phaseActor = byId('phase-actor');
  phaseActor.textContent = task.phase.actor ? `Actor: ${task.phase.actor}` : '';
  phaseActor.hidden = !task.phase.actor;

  byId('last-updated').textContent = `Updated ${formatShortTime(snap.generated_at)}`;

  // Banners
  const bannerStack = byId('banner-stack');
  bannerStack.replaceChildren();
  if (task.is_historical_iteration && task.selected_iteration !== null && st.iteration > 0) {
    const b = el('div', 'banner tone-warning');
    const row = el('div', 'banner-row');
    row.append(el('strong', undefined, `Viewing ${task.iteration_data.name || `iter-${String(task.selected_iteration).padStart(2, '0')}`} (historical)`));
    const backBtn = el('button', 'mini-btn', `Back to active (iter-${String(st.iteration).padStart(2, '0')})`);
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => {
      uiState.selectedIteration = st.iteration;
      uiState.requestSeq += 1;
      void fetchSnapshot();
    });
    row.append(backBtn);
    b.append(row);
    b.append(el('span', undefined, `Phase, locks & swarm cards reflect live iter-${String(st.iteration).padStart(2, '0')}.`));
    bannerStack.append(b);
  }
  const snapWarnings = Array.isArray(snap.warnings) && snap.warnings.length > 0
    ? snap.warnings
    : (Array.isArray(task.warnings) ? task.warnings : []);
  if (snapWarnings.length > 0) {
    const hasErrWarn = snapWarnings.some((w) => w.severity === 'error');
    const b = el('div', `banner ${hasErrWarn ? 'tone-danger' : 'tone-warning'}`);
    b.append(el('strong', undefined, `${snapWarnings.length} Monitor Warning${snapWarnings.length === 1 ? '' : 's'}`));
    if (snapWarnings.length <= 2) {
      for (const w of snapWarnings) {
        b.append(el('span', undefined, `${w.scope}: ${w.message}`));
      }
    } else {
      const det = el('details', 'warnings-disclosure');
      det.append(el('summary', undefined, 'Show warning details'));
      const ul = el('ul', 'warnings-list');
      for (const w of snapWarnings) {
        ul.append(el('li', undefined, `[${w.code}] ${w.scope}: ${w.message}`));
      }
      det.append(ul);
      b.append(det);
    }
    bannerStack.append(b);
  }
  if (task.lock.active) {
    const b = el('div', 'banner tone-active');
    const ownerKey = String(task.lock.owner || '').toLowerCase();
    let ownerLabel = LOCK_OWNER_LABELS[ownerKey] || (task.lock.owner ? `Task locked (${task.lock.owner})` : 'Task locked');
    if (ownerKey === 'swarm') {
      ownerLabel = isSingleLane
        ? 'Restricted Parallel Swarm running (1 lane)'
        : 'Restricted Parallel Swarm running (2 lanes)';
    }
    b.append(el('strong', undefined, ownerLabel));
    b.append(el('span', undefined, `PID ${task.lock.pid ?? '?'} · elapsed ${formatDuration(task.lock.elapsed_sec)}`));
    bannerStack.append(b);
  }
  if (git.invalid_base_commit) {
    const b = el('div', 'banner tone-danger');
    b.append(el('strong', undefined, 'INVALID BASELINE REF'));
    b.append(el('span', undefined, 'state.foundation_commit failed SHA validation and was ignored for git diff.'));
    bannerStack.append(b);
  }
  const statusUpper = String(st.status || '').toUpperCase();
  const isTerminal = statusUpper === 'PASS' || statusUpper === 'REJECT';
  if (git.branch_mismatch) {
    const b = el('div', isTerminal ? 'banner tone-idle' : 'banner tone-danger');
    b.append(el('strong', undefined, isTerminal ? `BRANCH CHANGED POST-${statusUpper}` : 'BRANCH MISMATCH'));
    b.append(el('span', undefined, `Expected '${git.expected_branch}', current '${git.current_branch}'.`));
    bannerStack.append(b);
  }
  if (git.live_frozen_violations.length > 0) {
    const b = el('div', isTerminal ? 'banner tone-warning' : 'banner tone-danger');
    b.append(el('strong', undefined, isTerminal ? `POST-${statusUpper} EDITS (${git.live_frozen_violations.length})` : `FROZEN VIOLATION (${git.live_frozen_violations.length})`));
    b.append(el('span', undefined, isTerminal ? `Edited after ${statusUpper} (informational): ${git.live_frozen_violations.join(', ')}` : git.live_frozen_violations.join(', ')));
    bannerStack.append(b);
  }
  if (Array.isArray(st.bypassed_guards) && st.bypassed_guards.length > 0) {
    const b = el('div', 'banner tone-warning');
    b.append(el('strong', undefined, 'GUARD BYPASSED'));
    b.append(el('span', undefined, `Manual override(s) recorded: ${st.bypassed_guards.join(', ')}`));
    bannerStack.append(b);
  }
  const fo = task.failover;
  if (fo.state === 'STOP_ESCALATION') {
    const b = el('div', 'banner tone-danger');
    b.append(el('strong', undefined, 'STOP ESCALATION'));
    b.append(el('span', undefined, fo.last_reason || 'Primary and fallback models failed operationally. Human decision required.'));
    bannerStack.append(b);
  } else if (['FALLBACK_ACTIVE', 'PRIMARY_RETRY', 'FAILOVER_CHECKPOINT', 'RECOVERY_COMPLETE'].includes(fo.state)) {
    const b = el('div', 'banner tone-warning');
    b.append(el('strong', undefined, fo.state.replace(/_/g, ' ')));
    b.append(el('span', undefined, fo.last_reason || `Active model: ${fo.active_model || 'N/A'}`));
    bannerStack.append(b);
  } else if (st.last_error && BANNER_ERROR_STATUSES.has(statusUpper)) {
    const b = el('div', 'banner tone-danger');
    b.append(el('strong', undefined, statusUpper));
    b.append(el('span', undefined, st.last_error));
    bannerStack.append(b);
  } else if (statusUpper === 'REPAIRING') {
    const b = el('div', 'banner tone-warning');
    b.append(el('strong', undefined, 'REPAIRING'));
    b.append(el('span', undefined, st.last_error || 'Lane self-test repair loop in progress.'));
    bannerStack.append(b);
  }

  // Stepper
  const stepItems = Array.from(document.querySelectorAll<HTMLLIElement>('#pipeline-stepper li'));
  for (const li of stepItems) {
    const step = Number(li.dataset.step);
    li.className = '';
    li.removeAttribute('aria-current');
    if (task.phase.tone === 'success') {
      li.classList.add('done');
    } else if (step < task.phase.step_index) {
      li.classList.add('done');
    } else if (step === task.phase.step_index) {
      li.classList.add(task.phase.tone === 'idle' ? 'active' : task.phase.tone);
      li.setAttribute('aria-current', 'step');
    }
  }

  // KPIs (scope verify to active iteration; never render rework X/0)
  byId('kpi-iter').textContent = String(st.iteration || 0);
  const kpiRework = byId('kpi-rework');
  const hasMaxRework = st.max_rework !== null && st.max_rework !== undefined && st.max_rework > 0;
  kpiRework.textContent = hasMaxRework ? `${st.rework_count}/${st.max_rework}` : String(st.rework_count);
  kpiRework.className = `kpi-value${hasMaxRework && st.rework_count >= (st.max_rework as number) ? ' tone-warning' : ''}`;

  const kpiFindings = byId('kpi-findings');
  kpiFindings.textContent = String(st.open_findings.length);
  kpiFindings.className = `kpi-value${st.open_findings.length > 0 ? ' tone-danger' : ' tone-success'}`;

  const kpiVerify = byId('kpi-verify');
  const activeVerify = st.last_verify && Number(st.last_verify.iteration) === Number(st.iteration)
    ? st.last_verify
    : null;
  if (activeVerify) {
    kpiVerify.textContent = activeVerify.passed ? 'PASS' : `FAIL (${activeVerify.exit_code})`;
    kpiVerify.className = `kpi-value${activeVerify.passed ? ' tone-success' : ' tone-danger'}`;
  } else if (st.last_verify) {
    kpiVerify.textContent = `STALE (i${st.last_verify.iteration})`;
    kpiVerify.className = 'kpi-value tone-warning';
  } else {
    kpiVerify.textContent = 'Pending';
    kpiVerify.className = 'kpi-value';
  }

  // Tab counts (findings badge shows open findings count)
  const evalData = task.iteration_data.eval;
  const evalFindings = evalData.findings || [];
  const openFindingsCount = evalData.exists
    ? evalFindings.filter((f) => !CLOSED_FINDING_STATUSES.has(String(f.status || '').toUpperCase())).length
    : st.open_findings.length;
  const fCountBadge = byId('tab-findings-count');
  fCountBadge.textContent = String(openFindingsCount);
  fCountBadge.hidden = openFindingsCount === 0;

  const dCountBadge = byId('tab-diff-count');
  dCountBadge.textContent = String(git.total_changed_files);
  dCountBadge.hidden = git.total_changed_files === 0;

  // Overview: Swarm Mode vs Legacy Model Monitor
  byId('swarm-lanes-card').hidden = !isSwarm;
  byId('swarm-queue-card').hidden = !isSwarm;
  byId('integration-card').hidden = !isSwarm;
  byId('model-monitor-card').hidden = isSwarm;
  for (const pill of Array.from(document.querySelectorAll<HTMLButtonElement>('.swarm-only-pill'))) {
    const dualOnly = pill.dataset.dualOnly === 'true';
    pill.hidden = !isSwarm || (dualOnly && isSingleLane);
  }
  const ogSwarm = document.getElementById('optgroup-swarm') as HTMLOptGroupElement | null;
  const ogA1 = document.getElementById('optgroup-a1') as HTMLOptGroupElement | null;
  const ogA2 = document.getElementById('optgroup-a2') as HTMLOptGroupElement | null;
  if (ogSwarm) ogSwarm.disabled = !isSwarm;
  if (ogA1) ogA1.disabled = !isSwarm;
  if (ogA2) ogA2.disabled = !isSwarm || isSingleLane;
  syncLogPillSelection();

  if (isSwarm && sw) {
    const lanesGrid = byId('swarm-lanes-grid');
    lanesGrid.replaceChildren();
    lanesGrid.classList.toggle('single-lane', isSingleLane);
    let readyCount = 0;
    for (const a of sw.agents) {
      if (a.status === 'READY') readyCount += 1;
      const statusUp = String(a.status || '').toUpperCase();
      const isLaneFailed = TERMINAL_FAILED_LANE_STATUSES.has(statusUp);
      const isLaneRunning = statusUp === 'RUNNING' || Boolean(a.lock_active);
      const aTone = getStatusTone(a.status, a.used_fallback, a.lock_active);

      const tile = el('div', `model-tile state-${aTone}`);
      const head = el('div', 'model-tile-head');
      head.append(el('span', 'sub-label lane-title', a.agent_id));
      const pill = el('span', `model-status-pill tone-${aTone}`, formatFriendlyStatus(a.status));
      pill.title = a.status;
      pill.dataset.status = a.status;
      head.append(pill);
      tile.append(head);

      const titleRow = el('div', 'model-tile-title-row');
      const modelId = a.active_model || a.primary_model || 'N/A';
      const modelEl = el('div', 'model-tile-id', modelId);
      modelEl.title = a.primary_model && a.primary_model !== modelId ? `${modelId} (primary: ${a.primary_model})` : modelId;
      titleRow.append(modelEl);
      if (a.used_fallback) {
        titleRow.append(el('span', 'fallback-chip', 'Fallback'));
      }
      // M-03: live grace badge ONLY while actively running
      if (isLaneRunning && (a.grace_extended || a.stall_grace_extended)) {
        const gLabel = a.stall_grace_extended && a.stall_grace_sec
          ? `stall +${a.stall_grace_sec}s`
          : (a.grace_extended && a.grace_extra_sec ? `grace +${a.grace_extra_sec}s` : (a.stall_grace_extended ? 'stall grace' : 'grace'));
        const gChip = el('span', 'live-grace-chip', gLabel);
        gChip.title = 'Live timeout extension currently active for this running lane';
        titleRow.append(gChip);
      }
      tile.append(titleRow);

      // M-02: Native <progress> with semantic state styling
      const totalB = a.total_batches ?? 0;
      const doneB = a.completed_batches ?? 0;
      const pct = totalB > 0 ? Math.round((doneB / totalB) * 100) : (a.status === 'READY' ? 100 : 0);
      if (totalB > 0 || a.status === 'READY') {
        const pRow = el('div', 'progress-row');
        const pState = isLaneFailed ? 'danger' : (pct >= 100 ? 'done' : (aTone === 'warning' ? 'warning' : 'running'));
        const pMeta = el('div', `progress-meta state-${pState}`);
        const leftLbl = isLaneFailed
          ? `Stopped at ${totalB > 0 ? `${doneB}/${totalB}` : `${pct}%`}`
          : (totalB > 0 ? `Batches ${doneB}/${totalB}` : 'Completed');
        pMeta.append(el('span', undefined, leftLbl));
        pMeta.append(el('span', undefined, `${Math.max(0, Math.min(100, pct))}%`));
        pRow.append(pMeta);

        const prog = el('progress', `lane-progress state-${pState}`);
        prog.max = 100;
        prog.value = Math.max(0, Math.min(100, pct));
        prog.setAttribute(
          'aria-label',
          `${a.agent_id} batch progress: ${totalB > 0 ? `${doneB} of ${totalB}` : `${pct}%`}${isLaneFailed ? ', stopped' : (pct >= 100 ? ', done' : '')}`
        );
        pRow.append(prog);
        tile.append(pRow);
      }

      // M-05: Structured metric chip strip with <abbr> tooltips
      const chips = el('ul', 'metric-chips');
      const addMetric = (abbrText: string, titleText: string, valText: string, toneCls?: string) => {
        const li = el('li', `metric-chip${toneCls ? ` tone-${toneCls}` : ''}`);
        const ab = el('abbr', undefined, abbrText);
        ab.title = titleText;
        li.append(ab, el('strong', undefined, valText));
        chips.append(li);
      };
      addMetric('sw', 'Model switches used', String(a.failover_count), a.failover_count > 0 ? 'warning' : undefined);
      addMetric('rst', 'Real worktree resets to committed checkpoint', String(a.checkpoint_resets ?? 0), (a.checkpoint_resets ?? 0) > 0 ? 'danger' : undefined);
      addMetric('rep', 'In-place repair attempts on same model', String(a.repair_count ?? 0));
      addMetric('ret', 'Transient retries (429 / 5xx / network)', String(a.retry_count));
      if (a.elapsed_sec !== null && a.elapsed_sec !== undefined) {
        addMetric('t', 'Elapsed wall time', `${a.elapsed_sec}s`);
      }
      tile.append(chips);

      // Files count + batch summary
      const filesRow = el('div', 'path-compact');
      filesRow.append(el('span', 'path-compact-label', 'files:'));
      filesRow.append(el('span', 'path-compact-val', `${a.changed_files.length}/${a.editable_files.length}`));
      tile.append(filesRow);

      if (totalB > 1 && Array.isArray(a.batch_plan) && a.batch_plan.length > 0) {
        const bSummary = a.batch_plan
          .map((b) => `B${b.index}:${b.status === 'DONE' ? 'DONE' : b.status === 'RUNNING' ? 'RUN' : b.status === 'FAILED' ? 'FAIL' : 'WAIT'}`)
          .join(' · ');
        tile.append(el('div', 'meta-muted', bSummary));
      }
      if (a.branch) {
        const brRow = el('div', 'path-compact');
        brRow.append(el('span', 'path-compact-label', 'branch:'));
        const brVal = el('span', 'path-compact-val', compactPath(a.branch));
        brVal.title = a.branch;
        brRow.append(brVal);
        tile.append(brRow);
      }
      if (a.last_reason || a.last_error) {
        const msg = el('div', `failover-reason tone-${aTone === 'danger' ? 'danger' : 'warning'}`, a.last_error || a.last_reason || '');
        tile.append(msg);
      }
      if (a.reset_at) {
        const cd = formatCountdown(a.reset_at);
        const resetLine = el('div', 'meta-muted cooldown-line');
        resetLine.dataset.cooldownUntil = a.reset_at;
        resetLine.dataset.cooldownPrefix = 'Reset in ';
        resetLine.dataset.cooldownSuffix = ` (${formatLocalClock(a.reset_at)})`;
        resetLine.textContent = cd && !cd.expired
          ? `Reset in ${cd.text} (${formatLocalClock(a.reset_at)})`
          : `Reset Ready (${formatLocalClock(a.reset_at)})`;
        tile.append(resetLine);
      }
      // M-04: Compact last operation with ellipsis + tooltip + expandable full text
      if (a.last_operation) {
        const opRow = el('div', 'path-compact');
        opRow.append(el('span', 'path-compact-label', 'last:'));
        const compacted = compactPath(a.last_operation, a.worktree_dir || st.cwd);
        const opVal = el('span', 'path-compact-val', compacted);
        opVal.title = a.last_operation;
        opRow.append(opVal);
        tile.append(opRow);
        if (a.last_operation.length > 52) {
          const opDet = el('details', 'full-op-disclosure');
          opDet.append(el('summary', undefined, 'Full last op'));
          opDet.append(el('pre', 'full-op-pre', a.last_operation));
          tile.append(opDet);
        }
      }
      // M-07 + M-03: Collapsible failover timeline & historical grace record
      const foEvents = Array.isArray(a.failover_events) ? a.failover_events : [];
      const hasHistGrace = !isLaneRunning && (a.grace_extended || a.stall_grace_extended);
      if (foEvents.length > 0 || hasHistGrace) {
        const det = el('details', 'timeline-disclosure');
        det.append(el('summary', undefined, `Failover & events (${foEvents.length})`));
        if (hasHistGrace) {
          const parts: string[] = [];
          if (a.grace_extended) parts.push(a.grace_extra_sec ? `+${a.grace_extra_sec}s wall grace` : 'wall grace used');
          if (a.stall_grace_extended) parts.push(a.stall_grace_sec ? `+${a.stall_grace_sec}s stall grace` : 'stall grace used');
          det.append(el('div', 'meta-muted', `Historical timeout grace: ${parts.join(' · ')}`));
        }
        if (foEvents.length > 0) {
          const list = el('ul', 'fo-events-list');
          for (const ev of foEvents) {
            const li = el('li', 'fo-event-item');
            const evHead = el('div', 'fo-event-head');
            evHead.append(el('span', 'badge', ev.event));
            evHead.append(el('span', 'meta-muted', ev.ts ? formatShortTime(ev.ts) : 'n/a'));
            li.append(evHead);
            if (ev.from || ev.to || ev.category) {
              const route = [
                ev.from || ev.to ? `${ev.from || '-'} -> ${ev.to || '-'}` : '',
                ev.category || '',
              ].filter(Boolean).join(' · ');
              li.append(el('div', 'fo-event-route', route));
            }
            if (ev.reason) li.append(el('div', 'fo-event-reason', ev.reason));
            list.append(li);
          }
          det.append(list);
        }
        tile.append(det);
      }
      lanesGrid.append(tile);
    }
    const totalLanes = isSingleLane ? 1 : 2;
    const anyLaneFailed = sw.agents.some((a) => TERMINAL_FAILED_LANE_STATUSES.has(String(a.status || '').toUpperCase()));
    byId('swarm-mode-badge').textContent = anyLaneFailed && readyCount < totalLanes
      ? `${readyCount}/${totalLanes} READY · FAIL`
      : `${readyCount}/${totalLanes} READY`;
    byId('swarm-mode-badge').className = `phase-badge tone-${readyCount === totalLanes ? 'success' : (anyLaneFailed ? 'danger' : 'active')}`;

    const qList = byId('swarm-queue-list');
    qList.replaceChildren();
    let availCount = 0;
    let cooldownCount = 0;
    for (const q of sw.queue) {
      const qSafe = getSafeQueueStatusClass(q.status);
      if (qSafe.label === 'AVAILABLE') availCount += 1;
      const cd = q.cooldown_until ? formatCountdown(q.cooldown_until) : null;
      if (cd && !cd.expired) cooldownCount += 1;
      const li = el('li', qSafe.className);
      li.append(el('span', 'queue-idx', `#${q.index}`));
      li.append(el('span', 'queue-label', q.label));
      const tagText = q.owner ? `${qSafe.label} (${q.owner})` : qSafe.label;
      li.append(el('span', 'queue-status', tagText));
      if (q.cooldown_until && cd) {
        const cdEl = el('span', `queue-countdown${cd.expired ? ' expired' : ''}`, cd.expired ? 'Ready' : `Reset ${cd.text}`);
        cdEl.dataset.cooldownUntil = q.cooldown_until;
        cdEl.dataset.cooldownPrefix = 'Reset ';
        li.append(cdEl);
      }
      li.title = q.last_reason || q.id;
      qList.append(li);
    }
    byId('swarm-queue-summary').textContent = cooldownCount > 0
      ? `${availCount}/${sw.queue.length} available · ${cooldownCount} cooldown`
      : `${availCount}/${sw.queue.length} available`;

    const ig = sw.integration;
    const igBadge = byId('integration-badge');
    const igKv = byId('integration-kv');
    const igConf = byId('integration-conflicts-box');
    igKv.replaceChildren();
    if (!ig) {
      // M-06: Derive Phase 2 badge from lane states when integration hasn't run yet
      const anyErr = sw.agents.some((a) => TERMINAL_FAILED_LANE_STATUSES.has(String(a.status || '').toUpperCase()));
      const anyRun = sw.agents.some((a) => String(a.status || '').toUpperCase() === 'RUNNING' || Boolean(a.lock_active));
      const allReady = sw.agents.length > 0 && sw.agents.every((a) => String(a.status || '').toUpperCase() === 'READY');
      if (anyErr) {
        igBadge.className = 'phase-badge tone-danger';
        igBadge.textContent = 'Swarm FAIL';
        appendKv(igKv, 'Status', 'One or more lanes stopped before integration', 'tone-danger');
      } else if (anyRun) {
        igBadge.className = 'phase-badge tone-active';
        igBadge.textContent = 'Running';
        appendKv(igKv, 'Status', 'Waiting for active lane(s) to finish');
      } else if (allReady) {
        igBadge.className = 'phase-badge tone-active';
        igBadge.textContent = 'Integrating';
        appendKv(igKv, 'Status', 'All lanes READY — awaiting integration gate');
      } else {
        igBadge.className = 'phase-badge tone-idle';
        igBadge.textContent = 'PENDING';
        appendKv(igKv, 'Status', isSingleLane ? 'Waiting for agent-01 READY' : 'Waiting for both lanes READY');
      }
      igConf.hidden = true;
    } else {
      const igStatus = typeof ig.status === 'string' && ig.status.trim()
        ? ig.status.trim().toUpperCase()
        : (ig.passed ? 'INTEGRATED' : 'UNKNOWN');
      const igTone = ig.passed ? 'success' : (getStatusTone(igStatus) === 'warning' ? 'warning' : 'danger');
      igBadge.className = `phase-badge tone-${igTone}`;
      igBadge.textContent = igStatus.replace(/_/g, ' ');
      if (ig.integration_branch) appendKv(igKv, 'Branch', ig.integration_branch);
      appendKv(igKv, 'Integrated files', String((ig.integrated_files || []).length));
      if (ig.iteration) appendKv(igKv, 'Iteration', String(ig.iteration));
      if (ig.rolled_back) appendKv(igKv, 'Rollback', 'Rolled back', 'tone-warning');
      if (ig.integration_test?.ran) {
        appendKv(
          igKv,
          'Integration test',
          ig.integration_test.passed ? 'PASS' : `FAIL (exit ${ig.integration_test.exit_code})`,
          ig.integration_test.passed ? 'tone-success' : 'tone-danger'
        );
      }
      if (Array.isArray(ig.frozen_violations) && ig.frozen_violations.length > 0) {
        appendKv(igKv, 'Frozen violations', ig.frozen_violations.join(', '), 'tone-danger');
      }
      if (Array.isArray(ig.ownership_violations) && ig.ownership_violations.length > 0) {
        appendKv(igKv, 'Ownership violations', ig.ownership_violations.join(', '), 'tone-danger');
      }
      const errNotes: string[] = [];
      if (ig.error) errNotes.push(ig.error);
      if (Array.isArray(ig.conflicts) && ig.conflicts.length > 0) {
        errNotes.push(...ig.conflicts.map((c) => `${c.file}: ${c.reason}`));
      }
      if (errNotes.length > 0) {
        igConf.hidden = false;
        igConf.textContent = errNotes.join(' | ');
      } else {
        igConf.hidden = true;
      }
    }
  }

  // Overview: OpenCode Model Monitor (Legacy Failover)
  const foBadge = byId('failover-state-badge');
  const foTone = fo.state === 'STOP_ESCALATION'
    ? 'danger'
    : ['RECOVERY_COMPLETE', 'PRIMARY_RETRY', 'FAILOVER_CHECKPOINT', 'FALLBACK_ACTIVE'].includes(fo.state)
      ? 'warning'
      : 'active';
  foBadge.className = `phase-badge tone-${foTone}`;
  foBadge.textContent = fo.state.replace(/_/g, ' ');

  const shortLabel = (modelId: string | null, fallbackLabel: string): string => {
    if (!modelId) return fallbackLabel;
    if (/deepseek/i.test(modelId)) return 'DeepSeek V4.1 Flash';
    if (/muse/i.test(modelId)) return 'Muse Ember 1.1';
    if (/big-pickle/i.test(modelId)) return 'Big Pickle';
    if (/mimo/i.test(modelId)) return 'MiMo V2.6 Flash';
    return modelId;
  };
  const pillTone = (statusText: string): Tone => {
    const s = statusText.toUpperCase();
    if (s === 'ACTIVE') return 'active';
    if (s === 'FAILED') return 'danger';
    return 'idle';
  };
  const pStatus = fo.primary_status || 'ACTIVE';
  const fStatus = fo.fallback_status || (fo.fallback_model ? 'STANDBY' : 'DISABLED');
  const pPill = byId('primary-model-status');
  pPill.className = `model-status-pill tone-${pillTone(pStatus)}`;
  pPill.textContent = pStatus.charAt(0) + pStatus.slice(1).toLowerCase();
  byId('primary-model-name').textContent = shortLabel(fo.primary_model, 'DeepSeek');
  byId('primary-model-name').title = fo.primary_model || '';

  const fPill = byId('fallback-model-status');
  fPill.className = `model-status-pill tone-${pillTone(fStatus)}`;
  fPill.textContent = fStatus.charAt(0) + fStatus.slice(1).toLowerCase();
  byId('fallback-model-name').textContent = fo.fallback_model
    ? shortLabel(fo.fallback_model, 'Muse Ember 1.1')
    : 'Disabled';
  byId('fallback-model-name').title = fo.fallback_model || '';

  const reasonBox = byId('failover-reason-box');
  if (fo.last_reason) {
    reasonBox.hidden = false;
    reasonBox.className = `failover-reason tone-${fo.state === 'STOP_ESCALATION' ? 'danger' : 'warning'}`;
    reasonBox.textContent = fo.last_reason;
  } else {
    reasonBox.hidden = true;
    reasonBox.textContent = '';
  }

  const foKv = byId('failover-kv');
  foKv.replaceChildren();
  appendKv(foKv, 'Active model', fo.active_model || st.model || 'N/A');
  appendKv(foKv, 'Retry count', String(fo.retry_count ?? 0));
  appendKv(foKv, 'Failover count', String(fo.failover_count ?? 0));
  appendKv(foKv, 'Last error', fo.last_category || st.last_error || 'None');
  appendKv(foKv, 'Git checkpoint', fo.git_checkpoint_available ? 'Available' : 'Unavailable');

  // Overview: Metadata
  const metaKv = byId('meta-kv');
  metaKv.replaceChildren();
  appendKv(metaKv, 'Task ID', st.task_id, undefined, st.task_id);
  const spent = st.budget?.spent_usd !== undefined ? Number(st.budget.spent_usd) : null;
  const maxCost = st.budget?.max_cost_usd !== undefined ? Number(st.budget.max_cost_usd) : null;
  let budgetNote = '';
  if (maxCost && maxCost > 0) {
    budgetNote = ` · $${(spent ?? 0).toFixed(2)}/$${maxCost}${st.budget?.accounting_mode ? ` (${st.budget.accounting_mode})` : ''}`;
  } else if (spent !== null && Number.isFinite(spent) && spent > 0) {
    budgetNote = ` · spent $${spent.toFixed(2)}${st.budget?.accounting_mode ? ` (${st.budget.accounting_mode})` : ''}`;
  }
  const rwDisplay = st.max_rework !== null && st.max_rework !== undefined && st.max_rework > 0
    ? `${st.rework_count}/${st.max_rework}`
    : String(st.rework_count);
  appendKv(
    metaKv,
    'v3.6.0 Limits',
    `runs ${st.swarm_runs ?? 0}/${st.max_swarm_runs ?? 7} · rw ${rwDisplay} · rp ${st.replan_count ?? 0}/${st.max_replan ?? 3}${budgetNote}`
  );
  const auditInScope = Number(st.audit_iteration || 0) === Number(st.iteration || 0);
  const auditStateText = st.audit_valid && auditInScope
    ? 'VALID'
    : (st.audit_valid ? `STALE (i${st.audit_iteration})` : 'PENDING');
  appendKv(
    metaKv,
    'Audit & Plan',
    `audit ${auditStateText} (${st.audit_rounds ?? 0}/${st.max_audit_rounds ?? 2}) · plan ${st.plan_approved ? 'APPROVED' : (st.strict_plan ? (st.plan_verified ? 'VERIFIED' : 'STRICT') : 'UNAPPROVED')}`,
    st.audit_valid && auditInScope ? 'tone-success' : undefined
  );
  if (st.awaiting_human_approval || st.final_decision_owner) {
    appendKv(
      metaKv,
      'Final Gate',
      `${st.awaiting_human_approval ? 'Awaiting human approval' : 'Active'}${st.final_decision_owner ? ` · owner ${st.final_decision_owner}` : ''}`,
      st.awaiting_human_approval ? 'tone-warning' : undefined
    );
  }
  if (st.baseline_check) {
    appendKv(
      metaKv,
      'Baseline Check',
      `${st.baseline_check.passed ? 'PASS' : `FAIL (exit ${st.baseline_check.exit_code ?? '?'})`}${st.baseline_check.cmd ? ` · ${st.baseline_check.cmd}` : ''}`,
      st.baseline_check.passed ? 'tone-success' : 'tone-danger'
    );
  }
  appendKv(
    metaKv,
    'Branch',
    git.current_branch
      ? `${git.current_branch}${git.branch_mismatch ? ` (expected ${git.expected_branch})` : ''}`
      : st.branch || 'N/A',
    git.branch_mismatch ? 'tone-danger' : undefined,
    git.current_branch || st.branch || undefined
  );
  const commitShort = st.foundation_commit ? st.foundation_commit.slice(0, 10) : (git.invalid_base_commit ? 'INVALID' : 'N/A');
  appendKv(
    metaKv,
    'Baseline',
    st.foundation_tag ? `${st.foundation_tag} (${commitShort})` : commitShort,
    git.invalid_base_commit ? 'tone-danger' : undefined
  );
  appendKv(metaKv, 'Model', st.model || 'N/A');
  if (isSwarm && task.swarm?.workload?.lanes) {
    const wl = task.swarm.workload;
    const w1 = wl.lanes?.['agent-01'];
    const w2 = wl.lanes?.['agent-02'];
    const wlParts: string[] = [];
    if (wl.execution_profile === 'core-first' && wl.phase1b_core) {
      wlParts.push(`Core ${wl.phase1b_core.share_pct}% (${wl.phase1b_core.file_count}f/${wl.phase1b_core.existing_loc}L)`);
    }
    if (w1) wlParts.push(`A1 ${w1.share_pct}% (${w1.file_count}f/${w1.existing_loc}L)`);
    if (w2 && !isSingleLane) wlParts.push(`A2 ${w2.share_pct}% (${w2.file_count}f/${w2.existing_loc}L)`);
    if (wlParts.length > 0) {
      if (wl.recommended_timeout_sec) wlParts.push(`${wl.recommended_timeout_sec}s`);
      appendKv(
        metaKv,
        'Workload',
        wlParts.join(' · '),
        (wl.overridden || (wl.warnings && wl.warnings.length > 0)) ? 'tone-warning' : undefined
      );
    }
  }
  appendKv(metaKv, 'Session', st.session_id || 'N/A');
  appendKv(metaKv, 'Updated', formatShortTime(st.updated_at));

  // Overview: Objective
  const objCard = byId('objective-card');
  if (task.spec.objective) {
    objCard.hidden = false;
    byId('spec-objective').textContent = task.spec.objective;
  } else {
    objCard.hidden = true;
  }

  // Overview: AC
  const acList = byId('ac-list');
  acList.replaceChildren();
  const acs = task.spec.merged_acceptance_criteria || [];
  let passCount = 0;
  for (const ac of acs) {
    const status = (ac.eval_status || (ac.checked ? 'PASS' : 'PENDING')).toUpperCase();
    if (status === 'PASS') passCount += 1;
    const li = el('li', 'ac-item');
    const badgeClass = status === 'PASS' ? 'ac-badge pass' : status === 'FAIL' ? 'ac-badge fail' : 'ac-badge';
    li.append(el('span', badgeClass, status));
    const wrap = el('div', 'ac-text-wrap');
    const topLine = el('div');
    topLine.append(el('span', 'ac-id', `${ac.id}:`));
    topLine.append(document.createTextNode(ac.text));
    wrap.append(topLine);
    if (ac.eval_evidence) {
      wrap.append(el('div', 'ac-evidence', ac.eval_evidence));
    }
    li.append(wrap);
    acList.append(li);
  }
  if (acs.length === 0) {
    acList.append(el('li', 'empty-inline', 'No Acceptance Criteria in spec.md yet.'));
  }
  byId('ac-summary').textContent = `${passCount}/${acs.length} PASS`;
  const acSourceBadge = byId('ac-source-badge');
  const acSrcIter = task.ac_eval_source_iteration ?? task.spec.ac_eval_source_iteration ?? null;
  if (acSrcIter !== null && task.selected_iteration !== null && acSrcIter !== task.selected_iteration) {
    acSourceBadge.hidden = false;
    acSourceBadge.textContent = `from iter-${String(acSrcIter).padStart(2, '0')}`;
  } else {
    acSourceBadge.hidden = true;
    acSourceBadge.textContent = '';
  }
  const acWarnBox = byId('ac-warning-box');
  const acWarnMsg = task.iteration_data.eval.ac_parse_warning || task.spec.ac_parse_warning || null;
  if (acWarnMsg) {
    acWarnBox.hidden = false;
    acWarnBox.textContent = acWarnMsg;
  } else {
    acWarnBox.hidden = true;
    acWarnBox.textContent = '';
  }

  // Overview: Scope Guard
  const frozenList = byId('frozen-list');
  frozenList.replaceChildren();
  const frozenRules = st.frozen_files.length > 0 ? st.frozen_files : task.spec.frozen_files;
  if (frozenRules.length === 0) {
    frozenList.append(el('li', 'empty-inline', 'No frozen files locked.'));
  } else {
    for (const rule of frozenRules) {
      const violated = git.live_frozen_violations.some((v) =>
        rule.endsWith('/') ? v.startsWith(rule) : v === rule
      );
      const li = el('li', `chip${violated ? ' violated' : ''}`);
      if (violated) li.append(makeWarningSvg());
      li.append(document.createTextNode(rule));
      frozenList.append(li);
    }
  }
  byId('scope-summary').textContent =
    git.live_frozen_violations.length > 0
      ? `${git.live_frozen_violations.length} violation${git.live_frozen_violations.length === 1 ? '' : 's'}`
      : 'Clean';

  const editableGroup = byId('editable-group');
  const editableList = byId('editable-list');
  editableList.replaceChildren();
  if (!isSwarm && task.spec.editable_files.length > 0) {
    editableGroup.hidden = false;
    for (const f of task.spec.editable_files) {
      editableList.append(el('li', 'chip', f));
    }
  } else {
    editableGroup.hidden = true;
  }

  const a1Group = byId('a1-editable-group');
  const a1List = byId('a1-editable-list');
  const a2Group = byId('a2-editable-group');
  const a2List = byId('a2-editable-list');
  a1List.replaceChildren();
  a2List.replaceChildren();
  if (isSwarm && sw?.ownership) {
    const f1 = sw.ownership['agent-01']?.editable_files || [];
    const f2 = isSingleLane ? [] : (sw.ownership['agent-02']?.editable_files || []);
    a1Group.hidden = f1.length === 0;
    a2Group.hidden = f2.length === 0;
    for (const f of f1) a1List.append(el('li', 'chip', f));
    for (const f of f2) a2List.append(el('li', 'chip', f));
  } else {
    a1Group.hidden = true;
    a2Group.hidden = true;
  }

  // Overview: Timeline (explicit branches for all v3.1/v3.5 events)
  const timelineList = byId('timeline-list');
  timelineList.replaceChildren();
  const hist = [...(task.history || [])].reverse();
  byId('timeline-count').textContent = `${hist.length} event${hist.length === 1 ? '' : 's'}`;
  if (hist.length === 0) {
    timelineList.append(el('li', 'empty-inline', 'No execution history yet.'));
  } else {
    for (const entry of hist) {
      const ev = String(entry.event || '').toUpperCase();
      let title = `Iter ${entry.iteration ?? '?'}`;
      let detail = '';
      let tone: Tone = 'active';
      if (ev === 'VERIFY') {
        title = `Iter ${entry.iteration ?? '?'} · VERIFY ${entry.passed ? 'PASS' : 'FAIL'}`;
        detail = `${entry.cmd || ''} (exit=${entry.exit_code ?? '?'})`;
        tone = entry.passed ? 'success' : 'danger';
      } else if (ev === 'EVAL') {
        title = `Iter ${entry.iteration ?? '?'} · EVAL ${entry.decision || ''}`;
        const parts: string[] = [];
        if (entry.open_findings && entry.open_findings.length > 0) {
          parts.push(`Open: ${entry.open_findings.join(', ')}`);
        }
        if (entry.note) parts.push(entry.note);
        detail = parts.join(': ');
        tone = entry.decision === 'PASS' ? 'success' : entry.decision === 'REJECT' ? 'danger' : 'warning';
      } else if (ev === 'PLAN_APPROVED') {
        title = `Iter ${entry.iteration ?? '?'} · PLAN APPROVED`;
        const parts: string[] = [];
        if (entry.by) parts.push(`by ${entry.by}`);
        if (entry.budget_note) parts.push(entry.budget_note);
        detail = parts.join(' · ');
        tone = 'success';
      } else if (ev === 'AUDIT_REJECTED') {
        title = `Iter ${entry.iteration ?? '?'} · AUDIT REJECTED`;
        const parts: string[] = [];
        if (entry.audit_rounds !== undefined) parts.push(`round ${entry.audit_rounds}`);
        if (Array.isArray(entry.issues) && entry.issues.length > 0) parts.push(entry.issues.join('; '));
        detail = parts.join(': ');
        tone = 'danger';
      } else if (ev === 'EVAL_BLOCKED') {
        title = `Iter ${entry.iteration ?? '?'} · EVAL BLOCKED (${entry.decision || 'LIMIT'})`;
        const parts: string[] = [];
        if (Array.isArray(entry.open_findings) && entry.open_findings.length > 0) {
          parts.push(`Open: ${entry.open_findings.join(', ')}`);
        }
        if (entry.note) parts.push(entry.note);
        detail = parts.join(': ');
        tone = 'danger';
      } else if (ev === 'SWARM_RUN') {
        const sStatus = typeof entry.status === 'string' ? entry.status.toUpperCase() : 'UNKNOWN';
        title = `Iter ${entry.iteration ?? '?'} · SWARM RUN → ${sStatus}`;
        const parts: string[] = [];
        if (Array.isArray(entry.agents) && entry.agents.length > 0) parts.push(`lanes: ${entry.agents.join(', ')}`);
        if (entry.error) parts.push(entry.error);
        detail = parts.join(' · ');
        tone = getStatusTone(sStatus);
      } else if (ev === 'SWARM_INTEGRATION') {
        const iStatus = typeof entry.status === 'string' ? entry.status.toUpperCase() : (entry.passed ? 'INTEGRATED' : 'FAILED');
        title = `Iter ${entry.iteration ?? '?'} · INTEGRATION ${iStatus}`;
        const parts: string[] = [];
        if (Array.isArray(entry.integrated_files)) parts.push(`files: ${entry.integrated_files.length}`);
        if (Array.isArray(entry.conflicts) && entry.conflicts.length > 0) parts.push(`conflicts: ${entry.conflicts.length}`);
        if (entry.error) parts.push(entry.error);
        detail = parts.join(' · ');
        tone = entry.passed || iStatus === 'INTEGRATED' ? 'success' : 'danger';
      } else {
        const fbTag = entry.used_fallback ? ' [Fallback]' : '';
        title = `Iter ${entry.iteration ?? '?'} · RUN (${entry.mode || 'new'})${fbTag} → ${entry.status || ''}`;
        const parts: string[] = [];
        if (entry.model) parts.push(`model: ${entry.model}`);
        if (entry.retry_count && entry.retry_count > 0) parts.push(`retries: ${entry.retry_count}`);
        if (entry.failover_reason) parts.push(entry.failover_reason);
        detail = parts.join(' · ');
        tone = entry.status === 'EXECUTED' ? (entry.used_fallback ? 'warning' : 'active') : getStatusTone(entry.status);
      }
      const li = el('li', `timeline-item tone-${tone}`);
      const head = el('div', 'timeline-head');
      head.append(el('span', undefined, title));
      head.append(el('span', 'meta-muted', formatShortTime(entry.at)));
      li.append(head);
      if (detail) li.append(el('div', 'timeline-sub', detail));
      timelineList.append(li);
    }
  }

  // Findings Tab
  renderIterPills('findings-iter-pills', task.iterations, task.selected_iteration);
  const evalMetaCard = byId('eval-meta-card');
  const evalMetaKv = byId('eval-meta-kv');
  evalMetaKv.replaceChildren();
  if (evalData.exists) {
    evalMetaCard.hidden = false;
    if (evalData.decision) appendKv(evalMetaKv, 'Decision', evalData.decision);
    if (evalData.reviewer) appendKv(evalMetaKv, 'Reviewer', evalData.reviewer);
    if (evalData.decision_maker) appendKv(evalMetaKv, 'Decision Maker', evalData.decision_maker);
    if (evalData.verify_cmd) appendKv(evalMetaKv, 'Verify', evalData.verify_cmd);
  } else {
    evalMetaCard.hidden = true;
  }

  const findingsList = byId('findings-list');
  const filterCountEl = byId('findings-filter-count');
  findingsList.replaceChildren();
  const filteredFindings = evalData.findings.filter((f) => {
    const stU = String(f.status || '').toUpperCase();
    const sevU = String(f.severity || '').toUpperCase();
    if (uiState.findingFilter === 'open') return !CLOSED_FINDING_STATUSES.has(stU);
    if (uiState.findingFilter === 'resolved') return CLOSED_FINDING_STATUSES.has(stU);
    if (uiState.findingFilter === 'blocking') return ['CRITICAL', 'MAJOR', 'BLOCKER', 'HIGH', 'P0', 'P1'].includes(sevU);
    return true;
  });
  filterCountEl.textContent = evalData.exists ? `${filteredFindings.length}/${evalData.findings.length} shown` : '';

  if (!evalData.exists) {
    const empty = el('div', 'card');
    empty.append(
      el(
        'p',
        'empty-inline',
        task.iteration_data.name
          ? `No eval.md for ${task.iteration_data.name} yet.`
          : 'No iterations yet.'
      )
    );
    findingsList.append(empty);
  } else if (evalData.findings.length === 0) {
    const empty = el('div', 'card');
    empty.append(el('p', 'empty-inline', 'No findings recorded for this iteration.'));
    findingsList.append(empty);
  } else if (filteredFindings.length === 0) {
    const empty = el('div', 'card');
    empty.append(el('p', 'empty-inline', 'No findings match the selected filter.'));
    findingsList.append(empty);
  } else {
    for (const f of filteredFindings) {
      const card = el('article', 'finding-card');
      const head = el('div', 'finding-head');
      const badges = el('div', 'finding-badges');
      badges.append(el('strong', undefined, f.id));
      const sevClass = f.severity.toLowerCase();
      badges.append(el('span', `badge ${['critical', 'major', 'minor'].includes(sevClass) ? sevClass : ''}`, f.severity));
      const stClass = f.status === 'RESOLVED' ? 'resolved' : f.status === 'OPEN' ? 'open' : '';
      badges.append(el('span', `badge ${stClass}`, f.status));
      if (f.lane) badges.append(el('span', 'badge', f.lane));
      head.append(badges);

      if (f.location) {
        const btn = el('button', 'file-link-btn', f.location);
        btn.type = 'button';
        const canOpen = Boolean(f.file_uri) && f.file_exists !== false;
        if (!canOpen) {
          btn.disabled = true;
          btn.title = f.file_uri ? 'File does not exist in workspace' : 'File path outside workspace or symlink';
        } else {
          btn.title = 'Open file in editor side pane';
          btn.addEventListener('click', () => {
            void openFileInHost(f.file_uri, f.location);
          });
        }
        head.append(btn);
      }
      card.append(head);
      if (f.description) card.append(el('p', 'finding-desc', f.description));
      if (f.evidence) card.append(el('pre', 'finding-evidence', f.evidence));
      findingsList.append(card);
    }
  }

  // Logs Tab
  renderIterPills('logs-iter-pills', task.iterations, task.selected_iteration);
  renderLogViewer();

  // Diff Tab
  byId('diff-base-label').textContent = git.base_commit
    ? `vs ${git.base_commit.slice(0, 10)}`
    : (git.invalid_base_commit ? 'invalid ref' : 'git status');
  byId('diff-stat-pre').textContent = git.diff_stat || (git.is_git_repo ? '(no changes from baseline)' : '(not a Git repository)');
  byId('diff-files-count').textContent = `${git.total_changed_files} file${git.total_changed_files === 1 ? '' : 's'}${git.truncated ? ' (first 150 shown)' : ''}`;
  const diffList = byId('diff-files-list');
  diffList.replaceChildren();
  if (git.files.length === 0) {
    diffList.append(el('li', 'empty-inline', 'No changed or untracked files.'));
  } else {
    for (const file of git.files) {
      const li = el('li', `diff-file-item${file.frozen_violation ? ' violated' : ''}`);
      const left = el('div', 'diff-file-left');
      left.append(el('span', 'diff-status-code', file.status));
      const linkBtn = el('button', 'file-link-btn', file.path);
      linkBtn.type = 'button';
      if (!file.file_uri || file.file_exists === false) {
        linkBtn.disabled = true;
        linkBtn.title = file.file_uri ? 'File deleted or missing' : 'File path outside workspace or symlink';
      } else {
        linkBtn.addEventListener('click', () => {
          void openFileInHost(file.file_uri, file.path);
        });
      }
      left.append(linkBtn);
      li.append(left);
      if (file.frozen_violation) {
        li.append(el('span', 'badge critical', 'FROZEN VIOLATION'));
      }
      diffList.append(li);
    }
  }
}

function renderSnapshot(snap: Snapshot, adoptSelection = true): void {
  uiState.snapshot = snap;
  if (adoptSelection) {
    if (snap.workspace) uiState.selectedCwd = snap.workspace;
    if (snap.selected_task_id) uiState.selectedTaskId = snap.selected_task_id;
    if (snap.task) uiState.selectedIteration = snap.task.selected_iteration;
  }

  renderWorkspaceSelectors(snap);

  byId('loading-view').hidden = true;
  if (snap.mode === 'active' && snap.task) {
    byId('standby-view').hidden = true;
    byId('active-view').hidden = false;
    renderActive(snap);
  } else {
    byId('active-view').hidden = true;
    byId('standby-view').hidden = false;
    byId('status-dot').className = 'status-dot tone-idle';
    const wsBox = byId('standby-workspace');
    if (snap.workspace) {
      wsBox.hidden = false;
      wsBox.textContent = snap.workspace;
    } else {
      wsBox.hidden = true;
    }
    byId('standby-title').textContent =
      snap.reason === 'no_workspace'
        ? 'Select a workspace to monitor'
        : snap.reason === 'explicit_not_found'
          ? 'Workspace directory not found'
          : snap.reason === 'no_tasks'
            ? 'The .duo-loop folder has no tasks'
            : 'No active .duo-loop task';
  }
  scheduleNextPoll();
}

function scheduleNextPoll(): void {
  if (uiState.pollTimer) {
    window.clearTimeout(uiState.pollTimer);
    uiState.pollTimer = null;
  }
  if (!uiState.autoPoll || document.hidden) return;
  if (uiState.consecutiveErrors > 0) {
    const backoffMs = Math.min(30000, 3000 * (2 ** Math.max(0, uiState.consecutiveErrors - 1)));
    uiState.pollTimer = window.setTimeout(() => {
      void fetchSnapshot();
    }, backoffMs);
    return;
  }
  const task = uiState.snapshot?.task;
  const statusUp = String(task?.state?.status || '').toUpperCase();
  const isTerminal = statusUp === 'PASS' || statusUp === 'REJECT';
  const agents = task?.swarm?.agents || [];
  const allLanesTerminal = Boolean(
    task?.swarm?.enabled &&
    agents.length > 0 &&
    agents.every((a) => TERMINAL_LANE_STATUSES.has(String(a.status || '').toUpperCase()) && !a.lock_active)
  );
  const hasLiveLock = Boolean(task?.lock?.active) || Boolean(agents.some((a) => a.lock_active));
  const isHotPhase = !allLanesTerminal && [
    'SWARM_RUNNING',
    'OPENCODE_RUNNING',
    'INTEGRATING',
    'VERIFYING',
    'AUDITING',
    'REPAIRING',
    'FALLBACK_ACTIVE',
    'PRIMARY_RETRY',
    'FAILOVER_CHECKPOINT',
  ].includes(String(task?.phase?.key || ''));
  const delay = (hasLiveLock || isHotPhase) ? 1500 : (uiState.snapshot?.mode === 'active' && !isTerminal && !allLanesTerminal) ? 3000 : 8000;
  uiState.pollTimer = window.setTimeout(() => {
    void fetchSnapshot();
  }, delay);
}

async function fetchSnapshot(): Promise<void> {
  if (uiState.inFlight) {
    // Queue a fresh poll so user clicks made while a request is in flight are never dropped.
    uiState.pendingRefetch = true;
    return;
  }
  uiState.inFlight = true;
  uiState.pendingRefetch = false;
  byId('refresh-bar').hidden = false;
  const seq = ++uiState.requestSeq;
  const reqCwd = uiState.selectedCwd;
  const reqTaskId = uiState.selectedTaskId;
  const reqIter = uiState.selectedIteration;

  try {
    const args: Record<string, string | number> = {};
    if (reqCwd) args.cwd = reqCwd;
    if (reqTaskId) args.task_id = reqTaskId;
    if (reqIter) args.iteration = reqIter;

    const result = await app.callServerTool({
      name: 'duo_monitor_snapshot',
      arguments: args,
    });
    // Drop stale responses if a newer selection/request superseded this call.
    if (seq < uiState.requestSeq || seq <= uiState.latestRenderedSeq) return;
    const selectionChanged =
      uiState.selectedCwd !== reqCwd ||
      uiState.selectedTaskId !== reqTaskId ||
      uiState.selectedIteration !== reqIter;
    if (selectionChanged) {
      uiState.pendingRefetch = true;
      return;
    }
    if (result?.structuredContent) {
      uiState.latestRenderedSeq = seq;
      uiState.consecutiveErrors = 0;
      uiState.lastErrorMsg = null;
      uiState.lastToastMsg = null;
      uiState.lastSuccessAt = new Date().toISOString();
      updateSyncStatusBar();
      renderSnapshot(result.structuredContent as unknown as Snapshot, true);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    uiState.lastErrorMsg = msg;
    if (seq >= uiState.requestSeq) {
      uiState.consecutiveErrors += 1;
      updateSyncStatusBar();
      showToast(`Failed to refresh data: ${msg}`, true);
    } else {
      updateSyncStatusBar();
    }
  } finally {
    uiState.inFlight = false;
    byId('refresh-bar').hidden = true;
    if (uiState.pendingRefetch) {
      uiState.pendingRefetch = false;
      void fetchSnapshot();
    } else {
      scheduleNextPoll();
    }
  }
}

function bindEvents(): void {
  byId('btn-refresh').addEventListener('click', () => {
    uiState.consecutiveErrors = 0;
    uiState.lastToastMsg = null;
    updateSyncStatusBar();
    void fetchSnapshot();
  });
  byId('btn-retry-sync').addEventListener('click', () => {
    uiState.consecutiveErrors = 0;
    uiState.lastToastMsg = null;
    updateSyncStatusBar();
    void fetchSnapshot();
  });

  const pollBtn = byId<HTMLButtonElement>('btn-poll-toggle');
  pollBtn.addEventListener('click', () => {
    uiState.autoPoll = !uiState.autoPoll;
    pollBtn.setAttribute('aria-pressed', String(uiState.autoPoll));
    byId('poll-label').textContent = uiState.autoPoll ? 'Live' : 'Paused';
    scheduleNextPoll();
  });

  byId<HTMLSelectElement>('workspace-select').addEventListener('change', (ev) => {
    const value = (ev.target as HTMLSelectElement).value;
    uiState.selectedCwd = value || null;
    uiState.selectedTaskId = null;
    uiState.selectedIteration = null;
    uiState.requestSeq += 1;
    void fetchSnapshot();
  });

  byId<HTMLSelectElement>('task-select').addEventListener('change', (ev) => {
    const value = (ev.target as HTMLSelectElement).value;
    uiState.selectedTaskId = value || null;
    uiState.selectedIteration = null;
    uiState.requestSeq += 1;
    void fetchSnapshot();
  });

  const togglePathBtn = byId<HTMLButtonElement>('btn-toggle-path');
  const manualForm = byId<HTMLFormElement>('manual-path-row');
  const manualInput = byId<HTMLInputElement>('manual-path-input');
  togglePathBtn.addEventListener('click', () => {
    const nextOpen = manualForm.hidden;
    manualForm.hidden = !nextOpen;
    togglePathBtn.setAttribute('aria-expanded', String(nextOpen));
    if (nextOpen) {
      manualInput.value = uiState.selectedCwd || '';
      manualInput.focus();
    }
  });
  manualForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const val = manualInput.value.trim();
    if (!val) return;
    uiState.selectedCwd = val;
    uiState.selectedTaskId = null;
    uiState.selectedIteration = null;
    uiState.requestSeq += 1;
    manualForm.hidden = true;
    togglePathBtn.setAttribute('aria-expanded', 'false');
    void fetchSnapshot();
  });

  // Tabs + keyboard navigation
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const name = tab.dataset.tab as 'overview' | 'findings' | 'logs' | 'diff';
      if (name) selectTab(name);
    });
    tab.addEventListener('keydown', (ev) => {
      const idx = tabs.indexOf(tab);
      let nextIdx = -1;
      if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
      else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = tabs.length - 1;
      if (nextIdx >= 0) {
        ev.preventDefault();
        const nextTab = tabs[nextIdx];
        const name = nextTab.dataset.tab as 'overview' | 'findings' | 'logs' | 'diff';
        selectTab(name, true);
      }
    });
  }

  // Sync hidden="until-found" find-in-page matches
  for (const panel of Array.from(document.querySelectorAll<HTMLElement>('[role="tabpanel"]'))) {
    panel.addEventListener('beforematch', () => {
      const name = panel.id.replace(/^panel-/, '') as 'overview' | 'findings' | 'logs' | 'diff';
      selectTab(name);
    });
  }

  // Interactive pipeline stepper detail
  const stepBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-step-btn]'));
  const stepDetail = byId('step-detail-box');
  for (const btn of stepBtns) {
    btn.addEventListener('click', () => {
      const sNum = Number(btn.dataset.stepBtn);
      const willClose = uiState.selectedStep === sNum;
      uiState.selectedStep = willClose ? null : sNum;
      for (const b of stepBtns) {
        b.setAttribute('aria-pressed', String(Number(b.dataset.stepBtn) === uiState.selectedStep));
      }
      if (uiState.selectedStep === null) {
        stepDetail.hidden = true;
        stepDetail.textContent = '';
      } else {
        stepDetail.hidden = false;
        stepDetail.textContent = STEP_DETAILS[uiState.selectedStep] || '';
      }
    });
  }

  // Findings severity/status filter chips
  const filterBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-finding-filter]'));
  for (const btn of filterBtns) {
    btn.addEventListener('click', () => {
      const f = (btn.dataset.findingFilter || 'all') as 'all' | 'open' | 'blocking' | 'resolved';
      uiState.findingFilter = f;
      for (const b of filterBtns) {
        const active = b.dataset.findingFilter === f;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      }
      if (uiState.snapshot?.mode === 'active' && uiState.snapshot.task) {
        renderActive(uiState.snapshot);
      }
    });
  }

  // Log source switcher (quick pills + grouped select + line search)
  const logButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#log-source-pills [data-log]'));
  for (const btn of logButtons) {
    btn.addEventListener('click', () => {
      const key = btn.dataset.log as LogKey;
      if (!key) return;
      uiState.activeLog = key;
      syncLogPillSelection();
      renderLogViewer();
    });
  }
  byId<HTMLSelectElement>('log-source-select').addEventListener('change', (ev) => {
    const key = (ev.target as HTMLSelectElement).value as LogKey;
    if (!key) return;
    uiState.activeLog = key;
    syncLogPillSelection();
    renderLogViewer();
  });
  byId<HTMLInputElement>('log-search-input').addEventListener('input', (ev) => {
    uiState.logQuery = (ev.target as HTMLInputElement).value || '';
    renderLogViewer();
  });

  // Wrap toggle
  const wrapBtn = byId<HTMLButtonElement>('btn-wrap');
  wrapBtn.addEventListener('click', () => {
    uiState.wrapLogs = !uiState.wrapLogs;
    wrapBtn.setAttribute('aria-pressed', String(uiState.wrapLogs));
    byId('log-viewer').classList.toggle('wrap', uiState.wrapLogs);
  });

  // Copy log
  byId('btn-copy-log').addEventListener('click', () => {
    const viewer = byId('log-viewer');
    void copyTextWithFallback(viewer.textContent || '', byId('btn-copy-log'), viewer);
  });

  // Paste manual path
  const pasteBtn = document.getElementById('btn-paste-path');
  if (pasteBtn) {
    pasteBtn.addEventListener('click', () => {
      void pasteTextWithFallback(manualInput, pasteBtn);
    });
  }

  // Copy findings summary
  const copyFindingsBtn = document.getElementById('btn-copy-findings');
  if (copyFindingsBtn) {
    copyFindingsBtn.addEventListener('click', () => {
      const fList = uiState.snapshot?.task?.iteration_data?.eval?.findings || [];
      const text = fList.length > 0
        ? fList.map((f) => `${f.id} [${f.severity}/${f.status}] ${f.location || '-'}: ${f.description || ''}`).join('\n')
        : (byId('findings-list').textContent || '');
      void copyTextWithFallback(text, copyFindingsBtn, byId('findings-list'));
    });
  }

  // Copy diff stat & changed files
  const copyDiffBtn = document.getElementById('btn-copy-diff');
  if (copyDiffBtn) {
    copyDiffBtn.addEventListener('click', () => {
      const g = uiState.snapshot?.task?.git;
      const parts: string[] = [];
      if (g?.diff_stat) parts.push(g.diff_stat);
      if (g?.files?.length) parts.push(g.files.map((f) => `${f.status} ${f.path}`).join('\n'));
      void copyTextWithFallback(parts.join('\n\n') || byId('diff-stat-pre').textContent || '', copyDiffBtn, byId('diff-stat-pre'));
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && uiState.autoPoll) {
      void fetchSnapshot();
    } else {
      scheduleNextPoll();
    }
  });
  window.addEventListener('focus', () => {
    if (!document.hidden && uiState.autoPoll) {
      void fetchSnapshot();
    }
  });
}

async function init(): Promise<void> {
  bindEvents();
  ensureCountdownTimer();

  // Register handlers BEFORE connect() so no initial notification is missed.
  app.ontoolinput = ({ arguments: args }) => {
    if (args && typeof args === 'object') {
      const rec = args as Record<string, unknown>;
      let changed = false;
      if (typeof rec.cwd === 'string' && rec.cwd.trim() && rec.cwd.trim() !== uiState.selectedCwd) {
        uiState.selectedCwd = rec.cwd.trim();
        changed = true;
      }
      if (typeof rec.task_id === 'string' && rec.task_id.trim() && rec.task_id.trim() !== uiState.selectedTaskId) {
        uiState.selectedTaskId = rec.task_id.trim();
        changed = true;
      }
      if (changed) {
        uiState.selectedIteration = null;
        uiState.requestSeq += 1;
        uiState.pendingRefetch = false;
      }
    }
  };

  app.ontoolresult = (result) => {
    if (result?.structuredContent) {
      const snap = result.structuredContent as unknown as Snapshot;
      const seq = ++uiState.requestSeq;
      uiState.latestRenderedSeq = seq;
      renderSnapshot(snap, true);
      if (snap.task?.iteration_data?.logs_deferred) {
        void fetchSnapshot();
      }
    }
  };

  app.ontoolcancelled = () => {
    scheduleNextPoll();
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostContext(ctx);
  };

  try {
    await app.connect();
    applyHostContext(app.getHostContext());
  } catch (err) {
    showToast(`Host connection warning: ${err instanceof Error ? err.message : String(err)}`, true);
  }

  // Fallback fetch if toolresult hasn't arrived quickly
  window.setTimeout(() => {
    if (!uiState.snapshot && !uiState.inFlight) {
      void fetchSnapshot();
    }
  }, 500);
}

export {
  bindEvents,
  compactPath,
  copyTextWithFallback,
  formatFriendlyStatus,
  pasteTextWithFallback,
  renderSnapshot,
  scheduleNextPoll,
  selectTab,
  uiState,
  updateSyncStatusBar,
};

if (!(globalThis as Record<string, unknown>).__DUO_TEST_NO_AUTO_INIT__) {
  init().catch((err) => {
    byId('loading-view').hidden = true;
    byId('standby-view').hidden = false;
    byId('standby-title').textContent = 'Failed to connect to MCP host';
    byId('standby-desc').textContent = err instanceof Error ? err.message : String(err);
  });
}
