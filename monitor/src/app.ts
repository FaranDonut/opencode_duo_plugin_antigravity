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
  task: null | {
    task_id: string;
    state: {
      task_id: string;
      cwd: string;
      execution_mode?: string;
      model: string | null;
      fallback_model?: string | null;
      active_model?: string | null;
      max_rework: number;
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
    selected_iteration: number;
    iteration_data: {
      number: number;
      name: string;
      logs_deferred?: boolean;
      eval: {
        exists: boolean;
        diff_basis: string | null;
        verify_cmd: string | null;
        test_log: string | null;
        reviewer: string | null;
        decision_maker: string | null;
        decision: string | null;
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

// Shared v3.5.0 status registry for lane pills, banners, and timeline events.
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
  TIMEOUT: 'danger',
  EXEC_ERROR: 'danger',
  STOP_ESCALATION: 'danger',
  REJECT: 'danger',
  BASELINE_CHECK_FAILED: 'danger',
  CORE_TAKEOVER_BLOCKED: 'danger',
  GLOBAL_AUTH_ERROR: 'danger',
};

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
  activeTab: 'overview' as 'overview' | 'findings' | 'logs' | 'diff',
  activeLog: 'test_log' as LogKey,
  autoPoll: true,
  wrapLogs: true,
  inFlight: false,
  pendingRefetch: false,
  requestSeq: 0,
  latestRenderedSeq: 0,
  pollTimer: null as number | null,
  toastTimer: null as number | null,
};

const app = new App({ name: 'OpenCode Duo Monitor', version: '3.5.0' }, {});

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
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function showToast(message: string, isError = false): void {
  const bar = byId('toast-bar');
  bar.textContent = message;
  bar.classList.toggle('error', isError);
  bar.hidden = false;
  if (uiState.toastTimer) window.clearTimeout(uiState.toastTimer);
  uiState.toastTimer = window.setTimeout(() => {
    bar.hidden = true;
  }, 3200);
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
      panel.removeAttribute('hidden');
      panel.tabIndex = 0;
    } else {
      panel.setAttribute('hidden', 'until-found');
      panel.removeAttribute('tabindex');
    }
  }
}

function syncLogPillSelection(): void {
  const logButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#log-source-pills [data-log]'));
  const activeBtn = logButtons.find((b) => b.dataset.log === uiState.activeLog);
  if (!activeBtn || activeBtn.hidden) {
    uiState.activeLog = 'test_log';
  }
  for (const btn of logButtons) {
    const isActive = btn.dataset.log === uiState.activeLog;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  }
}

function renderLogViewer(): void {
  const task = uiState.snapshot?.task;
  const logViewer = byId('log-viewer');
  const logMeta = byId('log-file-meta');
  if (!task) {
    logMeta.textContent = '—';
    logViewer.textContent = '(no active task)';
    return;
  }
  const logSlice = task.iteration_data.logs[uiState.activeLog];
  if (task.iteration_data.logs_deferred) {
    logMeta.textContent = `${task.iteration_data.name} · loading full redacted log…`;
    logViewer.textContent = '(loading log contents via app-only snapshot…)';
  } else if (!logSlice || !logSlice.exists) {
    logMeta.textContent = `${task.iteration_data.name} · file not found`;
    logViewer.textContent = '(no output for this log source yet)';
  } else {
    const truncNote = logSlice.truncated ? ' · tail (truncated)' : '';
    logMeta.textContent = `${task.iteration_data.name} · ${formatBytes(logSlice.size_bytes)}${truncNote}`;
    logViewer.textContent = logSlice.content || '(empty file)';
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

function appendKv(container: HTMLElement, key: string, value: string, valueClass?: string): void {
  container.append(el('dt', undefined, key));
  container.append(el('dd', valueClass, value));
}

function renderIterPills(containerId: string, iterations: Array<{ number: number; name: string }>, selected: number): void {
  const wrap = byId(containerId);
  wrap.replaceChildren();
  if (iterations.length === 0) {
    wrap.append(el('span', 'meta-muted', `iter-${String(selected).padStart(2, '0')}`));
    return;
  }
  for (const it of iterations) {
    const isActive = it.number === selected;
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
  if (git.branch_mismatch) {
    const b = el('div', 'banner tone-danger');
    b.append(el('strong', undefined, 'BRANCH MISMATCH'));
    b.append(el('span', undefined, `Expected '${git.expected_branch}', current '${git.current_branch}'.`));
    bannerStack.append(b);
  }
  if (git.live_frozen_violations.length > 0) {
    const b = el('div', 'banner tone-danger');
    b.append(el('strong', undefined, `FROZEN VIOLATION (${git.live_frozen_violations.length})`));
    b.append(el('span', undefined, git.live_frozen_violations.join(', ')));
    bannerStack.append(b);
  }
  if (Array.isArray(st.bypassed_guards) && st.bypassed_guards.length > 0) {
    const b = el('div', 'banner tone-warning');
    b.append(el('strong', undefined, 'GUARD BYPASSED'));
    b.append(el('span', undefined, `Manual override(s) recorded: ${st.bypassed_guards.join(', ')}`));
    bannerStack.append(b);
  }
  const fo = task.failover;
  const statusUpper = String(st.status || '').toUpperCase();
  if (fo.state === 'STOP_ESCALATION') {
    const b = el('div', 'banner tone-danger');
    b.append(el('strong', undefined, 'STOP ESCALATION'));
    b.append(el('span', undefined, fo.last_reason || 'Primary and fallback models failed operationally. Human decision required.'));
    bannerStack.append(b);
  } else if (['FALLBACK_ACTIVE', 'PRIMARY_RETRY', 'FAILOVER_CHECKPOINT', 'RECOVERY_COMPLETE'].includes(fo.state)) {
    const b = el('div', 'banner tone-warning');
    b.append(el('strong', undefined, fo.state.replace(/_/g, ' ')));
    b.append(el('span', undefined, fo.last_reason || `Active model: ${fo.active_model || '—'}`));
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

  // KPIs (scope verify to active iteration)
  byId('kpi-iter').textContent = String(st.iteration || 0);
  const kpiRework = byId('kpi-rework');
  kpiRework.textContent = `${st.rework_count}/${st.max_rework}`;
  kpiRework.className = `kpi-value${st.rework_count >= st.max_rework && st.max_rework > 0 ? ' tone-warning' : ''}`;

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
    kpiVerify.textContent = '—';
    kpiVerify.className = 'kpi-value';
  }

  // Tab counts (findings badge shows open findings count)
  const evalData = task.iteration_data.eval;
  const evalFindings = evalData.findings || [];
  const openFindingsCount = evalData.exists
    ? evalFindings.filter((f) => String(f.status || '').toUpperCase() !== 'RESOLVED').length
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
  syncLogPillSelection();

  if (isSwarm && sw) {
    const lanesGrid = byId('swarm-lanes-grid');
    lanesGrid.replaceChildren();
    lanesGrid.classList.toggle('single-lane', isSingleLane);
    let readyCount = 0;
    for (const a of sw.agents) {
      if (a.status === 'READY') readyCount += 1;
      const tile = el('div', 'model-tile');
      const head = el('div', 'model-tile-head');
      head.append(el('span', 'sub-label', a.agent_id));
      const aTone = getStatusTone(a.status, a.used_fallback, a.lock_active);
      head.append(el('span', `model-status-pill tone-${aTone}`, a.status));
      tile.append(head);
      tile.append(el('div', 'model-tile-id', a.active_model || a.primary_model || '—'));
      const batchTag = (a.total_batches && a.total_batches > 1)
        ? ` · batch: ${a.completed_batches ?? 0}/${a.total_batches}`
        : '';
      const meta = el('div', 'meta-muted', `retry: ${a.retry_count} · repair: ${a.repair_count ?? 0} · sw: ${a.failover_count} · files: ${a.changed_files.length}/${a.editable_files.length}${batchTag}`);
      tile.append(meta);
      if (a.total_batches && a.total_batches > 1 && Array.isArray(a.batch_plan) && a.batch_plan.length > 0) {
        const bSummary = a.batch_plan
          .map((b) => `B${b.index}${b.status === 'DONE' ? '✓' : b.status === 'RUNNING' ? '…' : b.status === 'FAILED' ? '!' : '○'}`)
          .join(' ');
        tile.append(el('div', 'meta-muted', `pacing: ${bSummary}`));
      }
      if (a.branch) tile.append(el('div', 'meta-muted', a.branch));
      if (a.last_reason || a.last_error) {
        const msg = el('div', `failover-reason tone-${aTone === 'danger' ? 'danger' : 'warning'}`, a.last_error || a.last_reason || '');
        tile.append(msg);
      }
      if (a.last_operation) {
        tile.append(el('div', 'meta-muted', `last: ${a.last_operation}`));
      }
      lanesGrid.append(tile);
    }
    const totalLanes = isSingleLane ? 1 : 2;
    byId('swarm-mode-badge').textContent = `${readyCount}/${totalLanes} READY`;
    byId('swarm-mode-badge').className = `phase-badge tone-${readyCount === totalLanes ? 'success' : 'active'}`;

    const qList = byId('swarm-queue-list');
    qList.replaceChildren();
    let availCount = 0;
    for (const q of sw.queue) {
      const qSafe = getSafeQueueStatusClass(q.status);
      if (qSafe.label === 'AVAILABLE') availCount += 1;
      const li = el('li', qSafe.className);
      li.append(el('span', 'queue-idx', `${q.index}.`));
      li.append(el('span', 'queue-label', q.label));
      const tagText = q.owner ? `${qSafe.label} (${q.owner})` : qSafe.label;
      li.append(el('span', 'queue-status', tagText));
      li.title = q.last_reason || q.id;
      qList.append(li);
    }
    byId('swarm-queue-summary').textContent = `${availCount}/${sw.queue.length} available`;

    const ig = sw.integration;
    const igBadge = byId('integration-badge');
    const igKv = byId('integration-kv');
    const igConf = byId('integration-conflicts-box');
    igKv.replaceChildren();
    if (!ig) {
      igBadge.className = 'phase-badge tone-idle';
      igBadge.textContent = 'PENDING';
      appendKv(igKv, 'Status', isSingleLane ? 'Waiting for agent-01 READY' : 'Waiting for both lanes READY');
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
    ? shortLabel(fo.fallback_model, 'MiMo V2.6 Flash')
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
  appendKv(foKv, 'Active model', fo.active_model || st.model || '—');
  appendKv(foKv, 'Retry count', String(fo.retry_count ?? 0));
  appendKv(foKv, 'Failover count', String(fo.failover_count ?? 0));
  appendKv(foKv, 'Last error', fo.last_category || st.last_error || 'None');
  appendKv(foKv, 'Git checkpoint', fo.git_checkpoint_available ? 'Available' : 'Unavailable');

  // Overview: Metadata
  const metaKv = byId('meta-kv');
  metaKv.replaceChildren();
  appendKv(metaKv, 'Task ID', st.task_id);
  const spent = st.budget?.spent_usd !== undefined ? Number(st.budget.spent_usd) : null;
  const maxCost = st.budget?.max_cost_usd !== undefined ? Number(st.budget.max_cost_usd) : null;
  let budgetNote = '';
  if (maxCost && maxCost > 0) {
    budgetNote = ` · $${(spent ?? 0).toFixed(2)}/$${maxCost}${st.budget?.accounting_mode ? ` (${st.budget.accounting_mode})` : ''}`;
  } else if (spent !== null && Number.isFinite(spent) && spent > 0) {
    budgetNote = ` · spent $${spent.toFixed(2)}${st.budget?.accounting_mode ? ` (${st.budget.accounting_mode})` : ''}`;
  }
  appendKv(
    metaKv,
    'v3.5.0 Limits',
    `runs ${st.swarm_runs ?? 0}/${st.max_swarm_runs ?? 7} · rw ${st.rework_count}/${st.max_rework} · rp ${st.replan_count ?? 0}/${st.max_replan ?? 3}${budgetNote}`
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
      : st.branch || '—',
    git.branch_mismatch ? 'tone-danger' : undefined
  );
  const commitShort = st.foundation_commit ? st.foundation_commit.slice(0, 10) : (git.invalid_base_commit ? 'INVALID' : '—');
  appendKv(
    metaKv,
    'Baseline',
    st.foundation_tag ? `${st.foundation_tag} (${commitShort})` : commitShort,
    git.invalid_base_commit ? 'tone-danger' : undefined
  );
  appendKv(metaKv, 'Model', st.model || '—');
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
  appendKv(metaKv, 'Session', st.session_id || '—');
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
      frozenList.append(el('li', `chip${violated ? ' violated' : ''}`, violated ? `⚠ ${rule}` : rule));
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
        detail = parts.join(' — ');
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
        detail = parts.join(' — ');
        tone = 'danger';
      } else if (ev === 'EVAL_BLOCKED') {
        title = `Iter ${entry.iteration ?? '?'} · EVAL BLOCKED (${entry.decision || 'LIMIT'})`;
        const parts: string[] = [];
        if (Array.isArray(entry.open_findings) && entry.open_findings.length > 0) {
          parts.push(`Open: ${entry.open_findings.join(', ')}`);
        }
        if (entry.note) parts.push(entry.note);
        detail = parts.join(' — ');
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
  findingsList.replaceChildren();
  if (!evalData.exists) {
    const empty = el('div', 'card');
    empty.append(el('p', 'empty-inline', `No eval.md for ${task.iteration_data.name} yet.`));
    findingsList.append(empty);
  } else if (evalData.findings.length === 0) {
    const empty = el('div', 'card');
    empty.append(el('p', 'empty-inline', 'No findings recorded for this iteration.'));
    findingsList.append(empty);
  } else {
    for (const f of evalData.findings) {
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
  const isRunning = Boolean(uiState.snapshot?.task?.lock?.active);
  const delay = isRunning ? 2500 : uiState.snapshot?.mode === 'active' ? 6000 : 10000;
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
      renderSnapshot(result.structuredContent as unknown as Snapshot, true);
    }
  } catch (err) {
    if (seq >= uiState.requestSeq) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Failed to refresh data: ${msg}`, true);
    }
  } finally {
    uiState.inFlight = false;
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

  // Log source switcher (lightweight log-only rerender)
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

  // Wrap toggle
  const wrapBtn = byId<HTMLButtonElement>('btn-wrap');
  wrapBtn.addEventListener('click', () => {
    uiState.wrapLogs = !uiState.wrapLogs;
    wrapBtn.setAttribute('aria-pressed', String(uiState.wrapLogs));
    byId('log-viewer').classList.toggle('wrap', uiState.wrapLogs);
  });

  // Copy log
  byId('btn-copy-log').addEventListener('click', async () => {
    const text = byId('log-viewer').textContent || '';
    try {
      await navigator.clipboard.writeText(text);
      showToast('Log copied to clipboard.');
    } catch {
      showToast('Clipboard is not available in this context.', true);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && uiState.autoPoll) {
      void fetchSnapshot();
    } else {
      scheduleNextPoll();
    }
  });
}

async function init(): Promise<void> {
  bindEvents();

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

  await app.connect();
  applyHostContext(app.getHostContext());

  // Fallback fetch if toolresult hasn't arrived quickly
  window.setTimeout(() => {
    if (!uiState.snapshot && !uiState.inFlight) {
      void fetchSnapshot();
    }
  }, 500);
}

init().catch((err) => {
  byId('loading-view').hidden = true;
  byId('standby-view').hidden = false;
  byId('standby-title').textContent = 'Failed to connect to MCP host';
  byId('standby-desc').textContent = err instanceof Error ? err.message : String(err);
});
