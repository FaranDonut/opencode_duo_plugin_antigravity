---
name: opencode-duo
description: >-
  Strictly opt-in OpenCode Duo v3.6.0 Restricted Parallel Swarm loop (3-in-1 with
  decoupled /agy-fast and lazy-loaded /pakai Sistem pack). Coordinates Antigravity Orchestrator (Neon High for Phase 1A
  and 3B in Plan Mode, Helium High for Phase 1B and 2 runner), Helium XHigh read-only
  auditor (Phase 3A), local qwen3:4b-instruct MCP context enricher, and two parallel OpenCode
  CLI lanes (DeepSeek + Muse Ember 1.1) with isolated Git worktrees, Shift-Left gates, sub-batch
  checkpoints, immutable exact-file ownership, 9-model atomic failover, and deterministic
  integration. ONLY activate when the user explicitly invokes "/opencode-duo",
  "aktifkan opencode-duo", "pakai duo opencode", "mulai duo", or selects a starter
  prompt from this plugin. NEVER activate automatically on normal coding, debugging,
  or review requests.
---

# OpenCode Duo (`v3.6.0`) — Restricted Parallel Swarm

> **Opt-In & Stop Rule:** Activate this skill only on explicit phrases: `"/opencode-duo"`, `"aktifkan opencode-duo"`, `"pakai duo opencode"`, or `"mulai duo"`. Stop immediately on `"stop duo"` or `"matikan opencode-duo"`.

**Core Principles:** Parallel execution, immutable file ownership, shared read-only context, smart timeout preservation, phase-ordered batching, quota-aware fallback, Shift-Left quality gates, bounded limits, and deterministic integration.

`v3.6.0` upgrades timeout/quota resilience over `v3.5.0`: Smart Timeout Preservation, Phase-Ordered Auto Batching (`impl -> docs -> tests`), `360s` timeout + `+60s` active-tool soft grace + `150s` stall timeout, clean-slate `init --overwrite`, fail-fast `FREE_QUOTA_EXHAUSTED` on `retryAfterMs > 60s`, 15s live heartbeat, leaner worker prompts, and speed-ordered fallback queue.

## 1. Auto-Co-Activation with `/agy-fast` (2-in-1, Decoupled)

When the user invokes `"/opencode-duo"`, activate `/agy-fast` automatically. Do not modify or merge the `agy-fast` plugin.

Read `C:\Users\Asus\.gemini\config\skills\agy-fast\SKILL.md` if it is not active yet. Use MCP tools (`mcp_agy-fast_fast_*`) when mounted. Otherwise use CLI fallback: `node "$env:USERPROFILE\.gemini\config\plugins\agy-fast\dist\mcp-server.mjs" --cli ...`.

- **Phase 1A (`Neon High`, read-only):** Use `batch_search`, `quick_outline`, and `read_file` to inspect relevant source files. Skip `node_modules/`, `dist/`, lockfiles, and binaries. Do not call `apply_edits` in Plan Mode.
- **Phase 1B (`Helium High`, core foundation):** Use `apply_edits` (`bestEffort: true` for 3+ files) and `run_checks` (`outputMode: "compact"`).
- **Phase 2 (`OpenCode CLI` lanes):** The runner passes read-only `agy-fast` CLI hints when found on disk or `PATH`. Lanes must stay inside their allowlist.
- **Phase 3A (`Helium XHigh`, auditor):** Pass the `agy-fast` brief, parallel `read_file`, and image hygiene rules to the subagent.
- **Phase 3B (`Neon High`, evaluator):** Review diffs and logs read-only with `agy-fast`.

### 1.1 Auto-Co-Activation with `/pakai` (Sistem Pack, Decoupled, Lazy-Loaded)

When the user explicitly invokes `"/opencode-duo"`, co-activate the `/pakai` **Sistem** pack automatically without modifying `pakai/SKILL.md` or `.agents/library/`. Explicit `/opencode-duo` invocation serves as the opt-in trigger for the Sistem pack only (never load §1B DS Pack). If `pakai` or `INDEX.md` is absent, skip gracefully without blocking.

- **Lazy-load `INDEX.md` only** (never bulk-read `.agents/library/` or duplicate full skill/rule bodies). Resolve in order:
  1. `PAKAI_INDEX` (if set and exists) → `index_source: "env"`
  2. `<cwd>/.agents/library/INDEX.md` → `index_source: "workspace"`
  3. `C:/Users/Asus/.gemini/antigravity/scratch/antigravity-unified-extensions/.agents/library/INDEX.md` → `index_source: "central"`
- **Priority rule:** `Keamanan > Instruksi Pengguna > Alur Kerja > Desain > Gaya Coding > Gaya Jawaban`.
- **Phase mapping (§1 Sistem Active entries only; select by task via `INDEX.md`):**
  - **1A (`Neon High`, read-only):** `rule:security-baseline` (when auth/input/secret/AI), `skill:writing-plans`, `skill:domain-modeling`, `skill:codebase-design`, `skill:api-design`, `skill:adversarial-doubt` (high-risk), `skill:security-hardening` (trust boundary), `skill:quality-constraints`, `skill:writing-for-agents` (agent docs/skills), `skill:ui-ux-pro-max` (UI/UX), `skill:mcp-builder` (MCP server).
  - **1B (`Helium High`):** `rule:coding-discipline`, `rule:security-baseline` (when relevant), `skill:tdd`, `skill:codebase-design`, `skill:api-design`, `skill:security-hardening`, `skill:quality-constraints`.
  - **2 (`OpenCode CLI` lanes, allowlist-bound):** Read-only hint for `rule:coding-discipline`, `skill:tdd`, and `skill:diagnosing-bugs` (repair loops).
  - **3A (`Helium XHigh`, read-only):** `rule:security-baseline` (when relevant), `skill:code-review`, `skill:verification-gate`, `skill:security-hardening`, `skill:adversarial-doubt`.
  - **3B (`Neon High`, read-only):** `skill:verification-gate`, `skill:receiving-review`, `eval:suite` (only for ecosystem changes).
  - **Optional terse prose:** `rule:terse-response` (never inside `[KONFIRMASI]` prompts or security warnings).
  - **Workflows & hook:** `workflow:feature-delivery`, `workflow:bug-triage-and-fix`, and `workflow:pre-merge-audit` are reference-only (do not override Duo phases). `hook:safety-guard` runs automatically only in workspaces with `.agents/hooks.json`.
- **Hard Boundaries & `[KONFIRMASI]` Gates:**
  - Always require explicit user `[KONFIRMASI]` before invoking `agent:*` (`agent:code-reviewer`, `agent:security-auditor`, `agent:test-engineer`), `mcp:*`, or risky external mutations.
  - §2 Optional (`Inactive`) components (`skill:office-docs`, `skill:webapp-testing`, `skill:graphify` CLI-only without MCP, `skill:ponytail-debt`, `skill:deprecation-migration`, `skill:observability`, `skill:performance-opt`) are on-demand only — never auto-loaded.
  - NEVER reference or load any §3 `Rejected` component from `INDEX.md`.

## 2. Actors, Orchestration & Components

| Group | Actor | Role |
| :--- | :--- | :--- |
| **ORCHESTRATOR** | `Neon High` | `1A PLAN` and `3B DECIDE` (same model, session, and Plan Mode) |
| **ORCHESTRATOR** | `Helium High` | `1B CORE FOUNDATION` (`~50%`, max `60%` frozen) and `2 SWARM` (runs the runner) |
| **NON-ORCHESTRATOR** | `Helium XHigh` | `3A AUDIT` (separate read-only subagent) |
| **NON-ORCHESTRATOR** | `DeepSeek` | `A1` executor (`~25%` remaining, min `20%`; `opencode/deepseek-v4.1-flash-free`) |
| **NON-ORCHESTRATOR** | `Muse Ember 1.1` | `A2` executor (`~25%` remaining, min `20%`; `opencode/muse-ember-1.1-free`) |
| **NON-ORCHESTRATOR** | `qwen3:4b-instruct` | Local MCP `context-enricher` (`enrich_task_context` via Ollama) |
| **NON-ORCHESTRATOR** | `runner` | Deterministic Node.js script (no LLM) |

Keep Antigravity orchestration settings and `exit_plan_mode` / `enter_plan_mode` unchanged. Phase 3B returns directly to the Phase 1A `Neon High` Plan Mode session.

- **Runner entrypoint:** `C:\Users\Asus\.gemini\config\plugins\opencode-duo\skills\opencode-duo\scripts\opencode_runner.mjs`
- **Helper modules:** `swarm_coordinator.mjs`, `ownership_guard.mjs`, `audit_validator.mjs`, `fallback_queue.mjs`, `worktree_manager.mjs`, `integration_gate.mjs`, `failover_controller.mjs`, `utils.mjs`
- **MCP Monitor (read-only `aux_pane`):** `opencode-duo_monitor` (`open_duo_monitor({ cwd, task_id })` returns a lean redacted summary)
- **MCP Context Enricher (read-only):** `context-enricher` (`enrich_task_context({ cwd, entry_files, doc_files, objective })`)
- **Artifact templates:** [templates.md](./references/templates.md)

## 3. Limits, Priorities & Mandatory Invariants

```text
LIMITS: repair=3 per batch and lane test; model_switch=3 per batch;
        rework=3 per task; replan=3 per task; swarm_runs<=7;
        optional budget cap (--max-cost-usd / --spent-usd) -> STOP (exit 2).
        rework_count and replan_count never reset on REPLAN or L2.
RULES:  No silent takeover. No single-agent degradation.
        Ownership or frozen violation -> HARD STOP (exit 3).
```

Three non-negotiable priorities:
1. **Orchestration Correctness:** Atomic JSON state (`writeJsonAtomic` with Windows retry), `acquireAtomicLock` (`linkSync` temp + token check; no `.lock` leak on exit), and deterministic caps.
2. **Execution Integrity:** `ownership.json` sealed with SHA-256 (`ownership_sha256`, including `self_test_cmd`). `frozen_files` uses Git diff `--no-renames -z` plus best-effort OS `0o444` (skips symlinks, preserves `+x`).
3. **Evaluation Integrity:** Evidence-backed read-only audit (`verify`, `test.log`, `findings.md`, `audit-report.md`, `audit-check`) and final user approval (`final_decision_owner: "USER"`).

Mandatory invariants:
1. **Root + Per-Lane Locking:** Acquire `.duo-loop/<TASK-ID>/.lock` (`owner: "swarm"`) before reading `state.json`. Use `agent-01/.lock` and `agent-02/.lock` for lane isolation, `runner/integration.lock` for integration, and `runner/model-registry.lock` for queue updates.
2. **Immutable Exact-File Allowlist:** Seal `ownership.json` with `ownership_sha256`, re-checked in `run`, `verify`, and `PASS`. Require exact paths without wildcards, trailing slashes, overlaps, or fallback mutations.
3. **Shared Read-Only Context:** Lanes may read non-secret source files, `interfaces.md`, `context-briefing.md`, and `runner/peer-context-agent-0X.md`.
4. **Evidence-Based Decisions:** `READY` marks lane completion only. `PASS` requires `state.integration.passed === true` with matching `state.integration.iteration`. It also requires zero violations, zero open `CRITICAL`/`MAJOR` findings (`MINOR`/`INFO` allowed), active-iteration `state.last_verify.passed === true`, non-empty `audit-report.md`, `state.audit_valid === true`, and user approval. `REWORK` requires concrete `file:line` locations and reproduction evidence in `iter-XX/findings.md`.
5. **Hard Stop on Limits & Failures:** Stop (`exit 127`) if preflight lacks two distinct primaries, Ollama (`qwen3:4b-instruct`), or MCP. Stop (`exit 2`) after rework #3, replan #3, `swarm_runs >= 7`, or budget exhaustion unless `--force-override` is approved. On `STOP_ESCALATION` (`exit 43`) or `REJECT`, enter Plan Mode and escalate. Never switch Phase 2 coding silently to `Helium High`. Record bypass flags (`--force-pass`, `--force-override`, `--allow-unverified-findings`, `--allow-imbalanced`, `--no-syntax-check`, `--no-cross-lane-check`, `--allow-no-change`, `--skip-ollama`, `--allow-no-commit`) in `state.bypassed_guards`.
6. **Review & Context Gates:** Phase 3A `ocr` is optional, read-only, and `delegate-only` (no API key, native mode, analysis flag, or auto-fix). Phase 1A Goldfish spec gate runs by default for `"core-first"` (one pass, zero prior chat history, read-only). Phase 1B `handoff.md` must pass the cold-start Walk Test before `init`.

Security baseline (`v3.5.0`):
- `assertSafeChildPath` calls `lstatSync` on every segment, rejects dangling symlinks and parent junctions, and checks `realpathSync` confinement.
- Path guards case-fold `.git` and `.duo-loop` (nested too) and reject `\0`, `:`, `C:`, trailing `.`/` `, and Windows device names.
- Path normalization applies NFC, collapses `./`, and case-folds on `win32`/`darwin`.
- `auditWorktreeChanges` uses `25 MB` `maxBuffer` and fails hard on any Git error (`exit 3` / `INTEGRATION_ERROR`).
- `checkFrozenViolations` uses `git diff --name-status --no-renames -z` plus untracked `-z` and propagates Git errors.
- `isSafeWorktreeRemovalTarget` confines worktree cleanup inside `repoCwd/.duo-loop/`.
- `redactSecrets` masks JSON, JSON-escaped `\"`, prefixed env vars, PEM/SSH keys, JWTs, provider tokens, `Basic`, and URL credentials before truncation.
- `validateTaskId` rejects `.`, `..`, leading/trailing dots, and `..` substrings; `batch.id` rejects `.`/`..` and `..`.
- Monitor validates `foundation_commit` (hex SHA/`HEAD`), disables `fsmonitor`/`pager`/`diff.external`/`textconv`, confines `file_uri` with `realpathSync`, and redacts every model-visible field.
- Monitor reads per-lane swarm logs (`agent-0X/model-switch.log`, `agent-0X/iter-XX/exec-report.jsonl`, `batch-progress.md`, `baseline-check.log`, `peer-context-agent-0X.md`).

---

## 4. Step 0 — Preflight (`doctor`, `[runner]`)

```powershell
node "C:\Users\Asus\.gemini\config\plugins\opencode-duo\skills\opencode-duo\scripts\opencode_runner.mjs" doctor --cwd "<REPO>"
```

1. Check Git (`isGitRepo`), branch, working tree, OpenCode CLI, `auth_ok`, `models_ok`, `agy-fast`, DeepSeek (`A1`), Muse Ember 1.1 (`A2`), 9-model queue, Ollama (`qwen3:4b-instruct`), and MCP.
2. Require `ok: true`, `ready: true`, `primaries_ready: true`, `dual_lane_ready: true`, `ollama.ok: true`, and `mcp.ok: true`. Missing queue models become `UNAVAILABLE` without failing preflight. The `agy_fast` (`decoupled: true`), `pakai` (`decoupled: true`, `pack: "sistem"`, `lazy_load: true`), and `ocr` (`delegate_ready`, `mode: "delegate-only"`) fields are informational and never block preflight.
3. **Warning:** If preflight fails (`exit 127`), stop and ask the user: `retry | cancel`. Never degrade to one lane silently.
4. Use `--skip-ollama` only in offline mock tests. It records `skip-ollama` in `state.bypassed_guards` during runs.
5. Tell the user once that free-tier models have rate limits and do not fit sensitive private code.

## 5. MCP Context Enricher (`[qwen3:4b-instruct]`)

Call `enrich_task_context({ cwd, entry_files, doc_files, objective })` or run:

```powershell
node "C:\Users\Asus\.gemini\config\plugins\opencode-duo\skills\opencode-duo\scripts\opencode_runner.mjs" enrich --cwd "<REPO>" --task "<TASK-ID>" --entry-files "src/a.ts,src/b.ts" --doc-files "README.md" --objective "..."
```

- Writes read-only `context-briefing.md` (CLI mode). Use it for context enrichment only, never to replace Phase 1A direct reading.
- **Lean Input Rule:** Pass only concise entrypoints/types/configs (`<= 4` files, `<= ~15 KB` total) to `qwen3:4b-instruct` so enrichment completes quickly (`~20–30s`) without hitting multi-chunk timeouts; Phase 1A (`Neon High`) reads large core files directly.
- **Secret & Host Guard:** Blocks `.env`, `.env.*` (except `.env.example`/`.env.sample`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `credentials.json`, and `.git/config`. Redacts the full bounded buffer before UTF-8 boundary slicing.
- **Loopback Default:** Accepts `127.0.0.1`, `localhost`, and `::1`. Non-loopback `OLLAMA_HOST` requires `OLLAMA_ALLOW_REMOTE_HOST=1`.
- **Tuned Streaming Settings:** `qwen3:4b-instruct` (`Q4_K_M`), `think=false`, `num_ctx=6144`, `num_predict=1024`, `prompt_overhead_tokens=512`, `max_prompt_tokens=4608`, `max_chunk_content_tokens=4008`, `temperature=0.0`, `repeat_penalty=1.1`, `num_gpu=34` (override via `OLLAMA_NUM_GPU`, incl. `auto`), `15 KB` chunk cap (~`12 KB` effective by token budget), 4-field JSON schema (deterministic exports), `keep_alive="10m"`.
- **Token Guard & Timeouts:** Checks estimated token budget against `num_ctx=6144`, splits oversized minified lines, and enforces `300s` first-token / `90s` chunk-gap timeouts.
- **Stream Integrity & Cancellation:** Requires `ev.done === true` at EOF, serializes concurrent calls, supports `notifications/cancelled`, and aborts on `stdin` close.
- **Server Env:** `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`, `OLLAMA_NUM_PARALLEL=1`, `OLLAMA_MAX_LOADED_MODELS=1`.
- **Pre-Phase-2 Unload:** `opencode_runner.mjs run` unloads `qwen3:4b-instruct` (`keep_alive=0`) inside the lock only when a lane will spawn.
- Retries a failed chunk once at chunk level. On second failure (`exit 128`, `ENRICHER_FAILED`), stop and ask: `retry | cancel`.

## 6. Phase 1A — Mature Planner (`Neon High`, Plan Mode, Read-Only)

Do not write repository files in Phase 1A. Draft a complete blueprint without placeholders (`TBD` / `TODO:`):

1. Read `context-briefing.md` only as enrichment.
2. Read all relevant source, entrypoint, config, interface, and test files from start to end.
3. Exclude `node_modules/`, `dist/`, build outputs, lockfiles, binaries, and caches to avoid auto-compaction.
4. Verify structure, functions, dependencies, conventions, tests, and platform limits directly in source files.
5. Design architecture, data/state flow, error contracts, and `interfaces.md` without cross-lane direct imports.
6. Draft `ownership.json` using `"execution_profile": "core-first"` with `"mode": "dual"` as the default. Assign ~50% core weight (`phase1b_core_files`, warn `> 55%`, max `60%`) to Phase 1B and list every path in `frozen_files`. Split the remaining work across `agent-01` (DeepSeek) and `agent-02` (Muse Ember 1.1) at ~25% each (min `20%` per lane). Use `"full-swarm"` (skeleton-only Phase 1B) or `"mode": "single"` (`<= 2` cohesive files) only as explicit opt-outs.
7. Draft defect/failure/model/timeout/fallback/context/edge-case risks, measurable `AC-1..N`, and concrete verification commands (unified **7-capability lens**: Bug Hunter, Error Hunter, Code Auditor, Quality Assessor, Quality Controller, Independent Evaluator, Optimization Assessor & Controller — embedded inside existing phases, never 7 separate agents).
8. Draft the Phase 1B foundation blueprint (full core modules plus leaf stubs for default `"core-first"`, or skeleton/stubs for opt-out `"full-swarm"`) and exact `frozen_files`.
9. Base the plan solely on direct reading and independent verification.
9.5. **1-Pass Goldfish Spec Gate (EGM pattern, default on `"core-first"`):**
    - **Trigger:** Run when ANY holds: `"core-first"` mode, `> 4` editable files across lanes, auth/secrets/DB/concurrency/locking/public API changes, or explicit user request. Skip `<= 2`-file or `"mode": "single"` tasks unless requested.
    - **Isolation:** Spawn exactly 1 fresh read-only subagent with zero Phase 1A chat transcript. Pass only drafted `spec.md`, `ownership.json`, `interfaces.md`, and referenced source paths.
    - **4-Check Rubric (max 1 pass, no debate loop):**
      1. Unstated assumptions, ambiguous terms, and incomplete error contracts.
      2. Contradictions across `spec.md`, `interfaces.md`, and `ownership.json` (including hidden cross-lane coupling).
      3. Missing edge cases, security risks, concurrency failure modes, or **Worktree & Bare-Runtime Isolation** pitfalls (`.venv`/Python paths, `PYTHONPATH=src`, absolute `.duo-loop` artifact paths in handoffs, lazy `__init__.py` imports for bare system `python`).
      4. Verification gap: confirm `--baseline-cmd`, `AC-1..N`, `self_test_cmd` (including per-batch commands when batches target distinct files), and `--integration-cmd` build and test every modified target.
    - Save concise output (when run) to optional `.duo-loop/<TASK-ID>/spec-review.md`. `Neon High` resolves valid items before Step 10 approval; the user stays final owner.
10. **User Plan & Cost Approval:** Ask the user to approve the plan and cost:
    - `revise` → stay in Phase 1A.
    - `cancel` → stop.
    - `approve` → call `exit_plan_mode` and move to Phase 1B.

## 7. Phase 1B — Core Foundation (`Helium High`)

1. In default `"core-first"` mode, implement `phase1b_core_files` fully (frozen after `BASE_SHA`, target ~50%, max `60%`) and write only stubs for lane files. In opt-out `"full-swarm"` mode, write only skeletal foundation code (directories, stubs, interfaces, types, signatures, test scaffolding). Ensure consistent interfaces, error contracts, layered timeout bounds, and test scaffolding.
2. Run foundation checks and confirm exit `0`.
3. Commit the baseline (`BASE_SHA`) on the task branch. Confirm `.duo-loop/` is in `.gitignore`.
4. Write `spec.md`, `ownership.json`, `interfaces.md`, `agent-01/handoff.md`, and `agent-02/handoff.md` into `.duo-loop/<TASK-ID>/`. Before `init`, run the **Cold-Start Walk Test (ICM pattern)** using `agent-0X/handoff.md` and referenced paths alone:
   - Entry point and ordered steps are unambiguous without prior chat history; reference `.duo-loop/<TASK-ID>/` artifacts by **absolute path** (since `.duo-loop/` does not exist inside isolated worktrees).
   - Every referenced path exists and matches `ownership.json`.
   - `allowlist` vs `frozen_files` boundaries are explicit, with a **Context Diet** note (do not bulk-read large frozen files already summarized in `interfaces.md`).
   - `self_test_cmd` is concrete with zero `TBD` or `TODO` placeholders.
   - Keep generated test files focused (`~150–250 LOC` covering contracts & edge cases; avoid oversized boilerplate), keep free-tier batches lean (`1–2` non-trivial files per batch), and define explicit `batches` (with per-batch `self_test_cmd` where helpful) when a lane mixes complex implementation, docs, and test files.
5. Initialize the swarm with Shift-Left init gates and limits:
   ```powershell
   node "C:\Users\Asus\.gemini\config\plugins\opencode-duo\skills\opencode-duo\scripts\opencode_runner.mjs" init --cwd "<REPO>" --task "<TASK-ID>" --ownership "<REPO>\.duo-loop\<TASK-ID>\ownership.json" --interfaces "<REPO>\.duo-loop\<TASK-ID>\interfaces.md" --baseline-cmd "<test/build command>" --strict-plan --require-plan-approval --max-rework 3 --max-replan 3 --max-swarm-runs 7 --max-repair-per-batch 3 --max-model-switch-per-batch 3 --tag "<TASK-ID>-foundation-v1" --frozen-files "src/contract.ts,tests/acceptance.test.ts"
   ```
   - `--baseline-cmd` verifies the foundation (`BASELINE_CHECK_FAILED`, exit `1`; timeout exit `124`).
   - `--strict-plan` locks plan validation into `run` (`INCOMPLETE_PLAN`, exit `1`).
   - `--require-plan-approval` blocks `run` until `approve-plan` runs.
   - Hybrid Workload Guard checks default caps (`<= 8` files, `<= 2500` LOC per lane), skew (`> 70%` warn, `> 85%` block), and cross-lane imports. In `"core-first"` mode, it warns above `55%`, blocks above `60%` (`CORE_TAKEOVER_BLOCKED`), and requires `>= 20%` per lane. `--allow-imbalanced` never waives `CROSS_LANE_IMPORT`.
6. Record approval and verify artifacts:
   ```powershell
   node "C:\Users\Asus\.gemini\config\plugins\opencode-duo\skills\opencode-duo\scripts\opencode_runner.mjs" approve-plan --cwd "<REPO>" --task "<TASK-ID>" --approved-by USER --budget-note "<cost note>"
   node "C:\Users\Asus\.gemini\config\plugins\opencode-duo\skills\opencode-duo\scripts\opencode_runner.mjs" plan-check --cwd "<REPO>" --task "<TASK-ID>"
   ```
7. Open the read-only side pane: `open_duo_monitor({ cwd: "<REPO>", task_id: "<TASK-ID>" })`.

## 8. Phase 2 — Restricted Parallel Swarm (`runner; A1 || A2`)

```powershell
node "C:\Users\Asus\.gemini\config\plugins\opencode-duo\skills\opencode-duo\scripts\opencode_runner.mjs" run --cwd "<REPO>" --task "<TASK-ID>" --agents all --require-plan-check --integration-cmd "<test/build command>"
```

Useful flags: `--batch-mode auto|halves|off`, `--batches-per-lane <N>`, `--max-files-per-batch <N>`, `--stall-timeout-sec 150`, `--lane-cmd-a1 "<cmd>"`, `--lane-cmd-a2 "<cmd>"`, `--spent-usd <N>`, `--skip-ollama`, `--ollama-host <url>`, `--ollama-model <name>`. Worktrees automatically link untracked `node_modules` and `.venv` junctions (skip with `--no-link-deps`) and inject `DUO_MAIN_REPO`, `DUO_WORKTREE_DIR`, plus worktree `src/` ahead of `PYTHONPATH` for `self_test_cmd` and `--integration-cmd`. Add `--no-syntax-check` or `--no-cross-lane-check` to skip those checks (logged in `bypassed_guards`). Add `--resume` to reclaim a dead-PID lock and skip `READY` lanes or `DONE` batches while preserving persisted `lane_repair_attempts`.

**Pre-Run Gate:** Acquire `.lock` before reading `state.json`. Check `strict_plan` / `--require-plan-check`, `plan_approval`, `swarm_runs < 7`, `rework <= 3` (bypassed only post-`REPLAN` when `replan_count <= max_replan`), finite non-negative `--spent-usd` budget, and `ownership_sha256` before spawning lanes. `init --overwrite` automatically cleans stale runtime artifacts (`iter-*`, `model-switch.log`, `peer-context-*.md`, `integration/`) while preserving plan files (`spec.md`, `interfaces.md`, `ownership.json`, `handoff.md`).

**Phase-Ordered Dynamic Sub-Batch Pacing (`v3.6.0`):**
- Follow explicit `batches` in `ownership.json` when present.
- Otherwise `auto` partitions files by phase tier first (**Tier 1:** implementation/config -> **Tier 2:** docs/rules -> **Tier 3:** tests) and balances weights (`100 + existing_loc`) inside each tier so tests never execute before implementation: `1` file → `1` batch; `2–6` files → `2` batches; `7+` files → `ceil(n/3)` batches.
- Adaptive timeout defaults to `360s` for free-tier/stub lanes (`300s` floor), plus one `+60s` active-tool soft grace if output occurred within the last `30s`, `150s` stall timeout, and a 15s live heartbeat updating `agent-0X/state.json`.
- All sub-batches in a lane share one `iter-XX`, worktree, branch, `--session`, and cumulative `agent-0X/iter-XX/batch-progress.md`. Worker instructions forbid reading other tasks under `.duo-loop/`.

**Shift-Left Post-Batch Gates & Checkpoints (No Model Fallback):**
1. Fast syntax check: `.js/.mjs/.cjs` (`node --check`), `.json` (`JSON.parse`), and `.py` (`py_compile` to temp `cfile`, no `__pycache__`, skips symlinks). Use build commands for TypeScript, Go, or Rust.
2. Post-batch cross-lane import scan on JS/TS files using bounded regex (`CROSS_LANE_IMPORT`; strips comments/strings, handles TS ESM `.js` → `.ts`/`.tsx` and dotted basenames).
3. Per-batch `self_test_cmd` and delta prose-only guard (`INCOMPLETE_NO_CHANGES`, diffed against `lastCheckpointSha` on Batch 2+ and `REWORK`).
4. Repair on the active model up to `3` times per batch. Exhaustion stops the lane (`exit 1`, `repair_exhausted: true`, persisted across `--resume`).
5. Commit a passing batch checkpoint: `duo(<TASK-ID>/<agentId>): checkpoint <batch>`.
6. Run per-lane `self_test_cmd` (up to `3` persisted repairs). Repair loops enforce `model_switch=3`, require passing `repGuard` before `READY`, run prose-only checks, and check budget between attempts.
7. **Completion Gate:** Dual mode requires `A1.READY && A2.READY`. Explicit `"mode": "single"` requires `A1.READY`. Otherwise stop without integration.

Write protection and budget notes:
- `chmod 0o444` is a best-effort guardrail (skips symlinks, preserves `+x`). Post-run Git diff auditing is authoritative.
- `--max-cost-usd` sums CLI JSONL `cost` fields without double-counting (`cost: 0` tracked), or uses manual `--spent-usd`. Budget persists before `exit 2`.

### Shared 9-Model Atomic Fallback Queue (`v3.6.0` Speed-Ordered)

1. `Big Pickle` (`opencode/big-pickle`)
2. `MiMo V2.6 Flash` (`opencode/mimo-v2.6-flash-free`)
3. `Hy4 Flash` (`opencode/hy4-flash-free`)
4. `Iceman` (`opencode/iceman-free`)
5. `Flint 1.1` (`opencode/flint-v1.1-free`)
6. `Nemotron 3.5 Super VL` (`opencode/nemotron-3.5-super-vl-free`)
7. `Nemotron 3.5 Lightning` (`opencode/nemotron-3.5-lightning-free`)
8. `SubQ Savant 1.4` (`opencode/subq-savant-1.4-free` — legacy; `UNAVAILABLE` if unlisted)
9. `Tidepool Alpha` (`opencode/tidepool-alpha` — legacy; `UNAVAILABLE` if unlisted)

### Error, Failover & Context-Aware Recovery Rules

| Condition | Action |
| :--- | :--- |
| Bug, failed test, build error, prose-only output, local env error | Keep active model; use bounded `repair <= 3` on batch/lane tests |
| `INTEGRATION_TEST_FAILED` (`exit 1`), `INTEGRATION_CONFLICT` (`exit 6`) | No model fallback (`trigger_model_fallback: false`); call `enter_plan_mode` for Phase 3B (`REWORK`, `L2`, or `REJECT`) |
| `FREE_QUOTA_EXHAUSTED` (`FreeUsageLimitError` with `retryAfterMs > 60s`) | `0` retries, `0` switches; mark all `opencode/*-free` models in cooldown until reset clock (`HH:MM`), stop (`exit 43`, `STOP_ESCALATION`) immediately |
| `HTTP 429` (short/transient), `HTTP 5xx`/`529`/`413`, network error, context overflow | Retry once (fresh session on overflow), keep partial edits, write `recovery.md`, reserve next queue model |
| Full `TIMEOUT` (`360s` + `+60s` active soft grace), `STALL_TIMEOUT` (`150s`) | `0` retries; **Smart Timeout Preservation**: preserve edits if `0` allowlist/frozen violations, `valid_changes > 0`, and syntax check passes (`recovery.md` instructs fallback to verify & finish); reset worktree only on broken syntax, violations, or `0` changes |
| Model `404` (`MODEL_UNAVAILABLE`) | `0` retries; save `failed-attempt-*.patch`, reset worktree safely, write post-reset `recovery.md`, switch model |
| `model_switch 3/3`, queue exhausted, or `GLOBAL_AUTH_ERROR` | Stop (`exit 43`, `STOP_ESCALATION`); call `enter_plan_mode` and ask the user |
| Ownership or `frozen_files` violation (edit/add/delete/rename) | **HARD STOP (`exit 3`)**; exclude from integration (`trigger_model_fallback: false`) |

Temporary failures (`429`, `5xx`, network, timeout, stall, context overflow, auth) become `COOLDOWN_TEMP`. Hard `404` failures become `UNAVAILABLE_HARD` across iterations (respects cooldown even on `QUEUE_EXHAUSTED`).

**Context-Aware Recovery:**
1. Confirm the previous writer stopped.
2. Save redacted logs (`<REDACTED>`), archived untracked files (only after successful copy), and post-reset Git status/diff when reset occurred.
3. Write `agent-0X/iter-XX/recovery.md` and append redacted `model-switch.log`.
4. Reload `spec.md`, `handoff.md`, `ownership.json`, `interfaces.md`, `peer-context`, and `recovery.md`.
5. Resume the same Agent ID, worktree, branch, and allowlist.

### Integration Gate (`runner`, `integration.lock`)

1. Unlink stale `agent-01.patch` / `agent-02.patch` and track only current-run patches.
2. Audit ownership, `frozen_files`, and Git errors (`audit_error` fails hard). Reject symlink patches (`120000`) and validate patch paths via `assertSafeChildPath`.
3. Check new patch conflicts before wiping prior integration. Auto-clean prior patches, deletions (`applied_deletions`), and added files (`cat-file -e`) when SHA-256 matches.
4. Run the cross-lane import backstop and `--integration-cmd` (bounded UTF-8 decoder, redacted `integration.log`).
5. Apply patches and untracked files atomically; rollback captures modes/symlinks/new dirs and reports real rollback errors (`rolled_back`). On `exit 1`/`3`/`6`, `trigger_model_fallback: false` and escalate to Phase 3B.

### Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Success (all gates passed) |
| `1` | Validation, prose-only, `SYNTAX_ERROR`, `CROSS_LANE_IMPORT`, `SELF_TEST_FAILED`, repair exhausted, integration test failure, unverified findings, or invalid audit |
| `2` | Cap reached (`MAX_REWORK_REACHED`, `MAX_REPLAN_REACHED`, `MAX_SWARM_RUNS_REACHED`, `BUDGET_EXHAUSTED`) — escalate to user |
| `3` | `SCOPE_VIOLATION`, `OWNERSHIP_VIOLATION`, or `OWNERSHIP_MUTATED` — hard stop |
| `4` | `BRANCH_MISMATCH` |
| `5` | `LOCKED` (active root, agent, or integration lock) |
| `6` | `INTEGRATION_CONFLICT` (no silent overwrite) |
| `42` | `RATE_LIMITED` (legacy mode when fallback is off) |
| `43` | `STOP_ESCALATION` (queue exhausted, `MODEL_SWITCH_LIMIT_REACHED`, or `GLOBAL_AUTH_ERROR`) |
| `124` | `TIMEOUT` |
| `127` | Preflight failed (Git, CLI, dual-lane models, Ollama `qwen3:4b-instruct`, or MCP — `retry | cancel`) |
| `128` | `ENRICHER_FAILED` (`qwen3:4b-instruct` failed after chunk retry — `retry | cancel`) |

## 9. Phase 3A — Independent Audit (`Helium XHigh`, Read-Only Subagent)

1. Run `git diff <foundation_commit>` and inspect the integrated result. In `"core-first"` mode, read and audit every file in `phase1b_core_files` directly to prevent Helium-family blind spots.
1A. **Optional OCR Delegation Lens** (run only when `ocr.delegate_ready === true`; never hard-stop on failure):
    - Pick the target mode: uncommitted workspace uses `ocr delegate preview --format json`. Committed changes use `ocr delegate preview --format json --from <foundation_commit> --to HEAD`. Mixed state runs **both** because range mode excludes staged, unstaged, and untracked files.
    - Read the exact JSON fields from `ocr delegate preview --format json` (check `ocr delegate preview --help` if unsure). Track checklist identity as **`(path, status)`** to keep staged delete plus untracked recreation distinct. Record `total_files`, `reviewed_files`, `skipped_files` (with concrete reason per file), and `coverage_rate`.
    - Run `ocr delegate rule --format json` with the exact same `--from`/`--to` flags as `preview` (verified on `ocr v1.15.2`; valid read-only checks are `ocr delegate preview`, `ocr delegate rule`, and `ocr rules check` — do not call non-existent `ocr rules list` / `ocr config show`). Chunk file-path arguments well inside Windows command-line limits. Interpret non-English rules accurately and write all outputs in the task language.
    - Fetch diffs with `git --no-pager diff --no-ext-diff --no-textconv --no-color` (range: `<merge_base>..<to>`; workspace: `HEAD` plus direct untracked reads). Inspect the old side of `deleted` files as drift context without counting them in `reviewed_files`.
    - In `"core-first"` mode, read every `phase1b_core_files` file directly. Optionally pass those paths to `ocr delegate rule --format json` for checklist rules.
    - If `ocr` is missing, `git < 2.41`, or delegation fails/times out, log `ocr_mode: skipped` and `ocr_skip_reason` in `iter-XX/audit-report.md`. Then continue with standard `git diff` and `verify`.
2. Run independent verification (verifies `ownership_sha256` inside lock):
   ```powershell
   node "C:\Users\Asus\.gemini\config\plugins\opencode-duo\skills\opencode-duo\scripts\opencode_runner.mjs" verify --cwd "<REPO>" --task "<TASK-ID>" --cmd "<test/build command>"
   ```
3. Audit cross-module consistency, ownership, and `frozen_files` using the **unified 7-capability lens** (read-only; never edit source code):
   - **Bug & Error Hunter:** Logic defects, state/transition bugs, null/type/schema mismatches, unhandled errors, race/lock/checkpoint gaps, subprocess cleanup/orphan risks.
   - **Code Auditor & Quality Assessor:** Contract consistency, config accuracy, maintainability, testability, regression exposure.
   - **Model, Timeout, Fallback & Optimization Lens:** Model assignment/suitability/routing consistency, layered timeouts (`request < tool < subprocess < lane < phase`), `retryAfterMs` / cooldown fail-fast, context/execution efficiency without sacrificing isolation.
3A. **Evidence Gate, Severity Normalization, Drift & Behavior Impact:**
    - Treat every OCR hit as a hypothesis. Verify it against code and `iter-XX/test.log` with concrete `file:line` and factual evidence (`>= 10` chars). Discard false positives silently to protect `rework <= 3`.
    - Normalize OCR severities in 7-column `iter-XX/findings.md` to `CRITICAL`, `MAJOR`, `MINOR`, or `INFO`, and prefix `Description` with a category tag when helpful (`[BUG]`, `[ERROR]`, `[CONFIGURATION]`, `[MODEL]`, `[TIMEOUT]`, `[FALLBACK]`, `[EXECUTION]`, `[PERFORMANCE]`, `[QUALITY]`). Map `critical` → `CRITICAL` and `high` → `MAJOR`. Map `medium` → `MAJOR` only for verified defects violating `AC-1..N`; else `MINOR`. Map `low` → `MINOR` or `INFO`.
    - **Spec & Interface Drift (EGM pattern) + Material Behavior Changes:** Compare integrated code against `spec.md` (`AC-1..N`, frozen boundaries), `interfaces.md`, and callers. Write compact sections in `iter-XX/audit-report.md` (far under `24 KB`; never paste raw rule JSON). Log blocking drift as `F-xx` in `findings.md`.
4. Record `F-xx` findings in `iter-XX/findings.md` (7-column table or heading/bullet block with `Severity:` and `Status:`). Save `iter-XX/test.log` and `iter-XX/audit-report.md`.
5. Validate audit artifacts (skips code fences/comments, rejects malformed non-empty files):
   ```powershell
   node "C:\Users\Asus\.gemini\config\plugins\opencode-duo\skills\opencode-duo\scripts\opencode_runner.mjs" audit-check --cwd "<REPO>" --task "<TASK-ID>"
   ```
   - Invalid once (`round < 2`) → run one more audit round (`AUDIT_INVALID_RETRY`).
   - Still invalid → `REJECT` (`AUDIT_INVALID_EXHAUSTED`) and escalate to the user.
6. Call `enter_plan_mode` to return to `Neon High`. Phase 3B continues using `eval-update` unchanged (`audit-report.md` and `findings.md` stay backward-compatible).

## 10. Phase 3B — Decision (`Neon High`, Same Session as Phase 1A)

As **Independent Evaluator & Quality Controller**, do not mark `PASS` solely because build/tests passed — verify finding validity, root-cause fixes, model routing, layered timeouts, fallback reliability, execution efficiency, and regression evidence.

- **`PASS`:** Run `eval-update --decision PASS`. Confirm `ownership_sha256`, `state.integration.iteration`, `state.last_verify.passed`, `state.audit_valid`, zero open `CRITICAL`/`MAJOR` (empty severity or unknown non-closed status blocks `PASS`), and user approval (`final_decision_owner: "USER"`). In `"core-first"` mode, cross-model verify `phase1b_core_files` too. Show the diff and optionally run `cleanup-worktrees`.
- **`REWORK`:** Allows #1–#3 per task (#4 exits `2`). Resets `state.integration = null`. Write `iter-XX/eval.md` (use the exact `## Acceptance Criteria Status` heading and `| AC | Status | Evidence |` table from templates.md so the Monitor can show `n/N PASS`) and new handoffs, then run `eval-update --decision REWORK --agents <agent-01|agent-02|all> --open-findings "..." --keep-active-model --primary-cooldown-sec 600`. `recommended_next_cmd` omits `--keep-active-model` because `run` does not accept that flag. Keep Agent ID, worktree, branch, and allowlist unchanged.
- **`REPLAN` (alias `L2`):** Use when foundation or ownership is wrong (`max_replan = 3`; never resets `rework_count`). Run `MCP -> 1A -> approval -> 1B (--update-baseline) -> 2`, then `eval-update --decision REPLAN --update-baseline --tag "<TASK-ID>-foundation-v2"`. Re-initializes `runner/model-registry.json` (including `single`↔`dual` shifts) and allows post-`REPLAN` Phase 2 runs even when `rework_count === 3`. Optionally run `cleanup-worktrees`. Exceeding `3` exits `2`.
- **`REJECT`:** Run `eval-update --decision REJECT` when unfixable or limits are exhausted. Stop and escalate to the user without silent takeover.
