# OpenCode Duo × `agy-fast` (`opencode-duo`) `v3.5.0`

<img width="2352" height="3861" alt="opencode-duo-detail (1)" src="https://github.com/user-attachments/assets/2f5b6887-6c54-4f70-ab7b-6464bde779f1" /> 

An **opt-in 2-in-1 plugin** runs a Restricted Parallel Swarm with decoupled `/agy-fast` routing. Invoking `"/opencode-duo"` activates `/agy-fast` automatically without editing `agy-fast`.

This README summarizes setup, commands, exit codes, and layout. See [SKILL.md](./skills/opencode-duo/SKILL.md) for the full protocol.

## Architecture Summary

- **Orchestrator:** `Neon High` (`1A PLAN`, `3B DECIDE` in Plan Mode) and `Helium High` (`1B FOUNDATION`, `2 SWARM`).
- **Non-Orchestrator:** `Helium XHigh` (`3A AUDIT`), `DeepSeek` (`A1`), `MiMo` (`A2`), local `qwen3:4b-instruct` MCP `context-enricher`, and the deterministic `runner`.
- **Enrichment Rule:** `context-enricher` enriches context only. It never replaces Phase 1A direct reading of relevant source files.
- **Hardening (`v3.5.0`):**
  - Atomic lock helper (`acquireAtomicLock`) removes `.lock` leaks on `process.exit()` and TOCTOU races.
  - Ownership and frozen checks use `25 MB` `maxBuffer` and fail hard on Git errors.
  - Path guards reject symlinks, dangling symlinks, junctions, nested `.git`, `.duo-loop` case variants, `:`, `\0`, `C:`, trailing `.`/` `, and Windows device names.
  - `frozen_files` checks use `git diff --name-status --no-renames -z` plus untracked `-z` scans.
  - `ownership.json` uses SHA-256 sealing (`ownership_sha256`), re-verified in `verify` and `PASS`; `self_test_cmd` is included in the digest.
  - OS `0o444` write protection is best-effort, skips symlinks, and preserves executable bits (`0o111`).
  - `integration.iteration` must match the active iteration on `PASS`, and resets on `REWORK` and swarm runs.
  - `integration_gate` clears stale patches, rejects symlink patches (`120000`), and rolls back cleanly on copy or mode failures.
  - `audit_validator` skips fenced code blocks and HTML comments, handles escaped `\|`, parses heading/bullet `findings.md`, and rejects malformed non-empty files.
  - `REPLAN` (`L2`) re-initializes `runner/model-registry.json` from updated `ownership.json` and allows post-`REPLAN` runs even when `rework_count === max_rework`.
  - `redactSecrets` masks JSON, JSON-escaped `\"`, prefixed env vars, PEM/SSH keys, JWTs, provider tokens, `Basic`, and URL credentials before truncation.
  - `context-enricher` blocks secret files (`.env`, `*.pem`, `*.key`, `credentials.json`) and defaults to loopback hosts. It also checks `num_ctx` token budget, retries failed chunks, requires `ev.done === true`, and supports cancellation.
  - `Monitor` validates `foundation_commit` as hex SHA or `HEAD` and uses safe Git diff flags. It confines `file_uri` via `realpathSync`, reads swarm logs, and returns a redacted summary.
  - `eval-update` outputs `recommended_next_cmd` without the nonexistent `--keep-active-model` flag on `run`.
- **Execution Guarantees:** Runs isolated Git worktrees, dynamic sub-batches, and explicit `"mode": "single"` for `<= 2` files. Optional `"execution_profile": "core-first"` assigns ~50% core work to Phase 1B (max 60%, min 20% per lane). Enforces Shift-Left gates (`--baseline-cmd`, `--strict-plan`, `.js/.mjs/.cjs/.json/.py` syntax checks, cross-lane scans), checkpoints, 9-model failover, and atomic integration with `applied_deletions` auto-clean.
- **Bounded Limits:** Sets `repair=3`, `model_switch=3`, `rework=3`, `replan=3` (no reset on `REPLAN`/`L2`), `swarm_runs<=7`, and optional budget caps. Enforces mandatory `findings.md`, `state.audit_valid` on `PASS` (`MINOR`/`INFO` allowed), `+1` audit retry, and `bypassed_guards`.
- **Side-Pane Monitor:** Read-only `opencode-duo_monitor` (`v3.5.0`) MCP App in English.
- **Flow Diagrams:** [Mermaid (`v3.5.0`)](./docs/opencode-duo-v3.5-flow.mmd) · [Draw.io (`v3.5.0`)](./docs/opencode-duo-v3.5-flow.drawio) · Archive: [`docs/archive/`](./docs/archive/).

## Prerequisites

- Git, Node.js (ESM), and OpenCode CLI with authenticated `opencode/deepseek-v4.1-flash-free` and `opencode/mimo-v2.6-flash-free`.
- Local **Ollama** at `http://127.0.0.1:11434` (loopback default; `OLLAMA_ALLOW_REMOTE_HOST=1` unlocks remote `OLLAMA_HOST`).
- Pull `qwen3:4b-instruct` (`Q4_K_M`, `ollama pull qwen3:4b-instruct`).
- Tuned settings: `think=false`, `num_ctx=6144`, `num_predict=2048`, `temperature=0.0`, `repeat_penalty=1.1`, `num_gpu=auto` (`OLLAMA_NUM_GPU`), `15 KB` chunks, 4-field JSON schema, `keep_alive="10m"`, and `300s`/`90s` timeouts.
- Server env vars: `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`, `OLLAMA_NUM_PARALLEL=1`, `OLLAMA_MAX_LOADED_MODELS=1`.
- Pre-Phase-2 unload calls `keep_alive=0` before spawning OpenCode lanes.
- **Optional Phase 3A OCR (`delegate-only`):** Install `@alibaba-group/open-code-review` (`npm install -g @alibaba-group/open-code-review`) with `Git >= 2.41`. No API key or OCR configuration is needed in delegation mode; optional `<repo>/.opencodereview/rule.json` follows https://open-codereview.ai. Override binary path with `OCR_BIN`.
- **Built-in Patterns & References:** No runtime plugin installs are required.
  - [alibaba/open-code-review](https://github.com/alibaba/open-code-review): optional read-only `delegate-only` preview/rule lens in Phase 3A.
  - [google/elephant-goldfish-model](https://github.com/google/elephant-goldfish-model): opt-in 1-pass Phase 1A Goldfish spec gate plus Phase 3A Spec & Interface Drift check.
  - [RinDig/icm-architect](https://github.com/RinDig/icm-architect): handoff catalog plus Phase 1B cold-start Walk Test (optional strictly outside the loop for messy repos).

## Activation & Stop Phrases

- Start: `"/opencode-duo"`, `"aktifkan opencode-duo"`, `"pakai duo opencode"`, `"mulai duo"`, or `jalankan opencode-duo doctor`.
- Stop: `"stop duo"` or `"matikan opencode-duo"`.

## Runner Commands (`opencode_runner.mjs`)

```powershell
# 0. Preflight check
node "...\opencode_runner.mjs" doctor --cwd "<REPO>" [--ollama-host <url>] [--ollama-model <name>] [--skip-ollama]

# MCP. Context enricher (qwen3:4b-instruct; 15 KB chunked stream, chunk retry 1x, exit 128 on failure)
node "...\opencode_runner.mjs" enrich --cwd "<REPO>" --task "<TASK-ID>" --entry-files "src/a.ts,src/b.ts" --doc-files "README.md" --objective "..."

# 1B. Initialize swarm, record user approval, and check plan quality
node "...\opencode_runner.mjs" init --cwd "<REPO>" --task "<TASK-ID>" --ownership "<ownership.json>" --interfaces "<interfaces.md>" --frozen-files "src/contract.ts,tests/acceptance.test.ts" [--baseline-cmd "npm test"] [--max-files-per-lane 8] [--max-loc-per-lane 2500] [--allow-imbalanced] [--strict-plan] [--require-plan-approval] [--max-rework 3] [--max-replan 3] [--max-swarm-runs 7] [--max-repair-per-batch 3] [--max-model-switch-per-batch 3] [--max-cost-usd <N>] [--tag "<tag>"]
node "...\opencode_runner.mjs" approve-plan --cwd "<REPO>" --task "<TASK-ID>" --approved-by USER --budget-note "..."
node "...\opencode_runner.mjs" plan-check --cwd "<REPO>" --task "<TASK-ID>"

# 2. Run parallel lanes + Shift-Left gates + checkpoints + Integration Gate
node "...\opencode_runner.mjs" run --cwd "<REPO>" --task "<TASK-ID>" --agents all --integration-cmd "npm test" [--batch-mode auto|halves|off] [--batches-per-lane <N>] [--max-files-per-batch <N>] [--max-repair-per-batch 3] [--max-model-switch-per-batch 3] [--require-plan-check] [--require-plan-approval] [--no-syntax-check] [--no-cross-lane-check] [--stall-timeout-sec 90] [--lane-cmd-a1 "<cmd>"] [--lane-cmd-a2 "<cmd>"] [--no-link-deps] [--spent-usd <N>] [--skip-ollama] [--ollama-host <url>] [--ollama-model <name>]

# Resume after runner crash (preserves lane_repair_attempts)
node "...\opencode_runner.mjs" run --cwd "<REPO>" --task "<TASK-ID>" --resume --integration-cmd "npm test"

# 3A. Independent verify and audit artifact check
node "...\opencode_runner.mjs" verify --cwd "<REPO>" --task "<TASK-ID>" --cmd "npm test"
node "...\opencode_runner.mjs" audit-check --cwd "<REPO>" --task "<TASK-ID>"

# 3B. Record decision (REPLAN/L2 does not reset rework_count)
node "...\opencode_runner.mjs" eval-update --cwd "<REPO>" --task "<TASK-ID>" --decision PASS|REWORK|REPLAN|L2|REJECT --agents all|agent-01|agent-02 --open-findings "F-01" [--keep-active-model] [--primary-cooldown-sec 600] [--findings-file "<path>"] [--update-baseline] [--tag "<tag>"] [--force-override]

# Inspect state or remove temporary worktrees
node "...\opencode_runner.mjs" status --cwd "<REPO>" --task "<TASK-ID>"
node "...\opencode_runner.mjs" cleanup-worktrees --cwd "<REPO>" --task "<TASK-ID>" [--delete-branches]
```

## Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Success (all gates passed) |
| `1` | Validation, gate, repair-exhausted, integration-test, evidence, or audit failure |
| `2` | Limit reached (`rework`, `replan`, `swarm_runs`, or `budget`) — escalate to user |
| `3` | `SCOPE_VIOLATION`, `OWNERSHIP_VIOLATION`, or `OWNERSHIP_MUTATED` |
| `4` | `BRANCH_MISMATCH` |
| `5` | `LOCKED` |
| `6` | `INTEGRATION_CONFLICT` (no silent overwrite) |
| `42` | `RATE_LIMITED` (legacy mode without fallback) |
| `43` | `STOP_ESCALATION` (queue exhausted, `model_switch` cap, or `GLOBAL_AUTH_ERROR`) |
| `124` | `TIMEOUT` |
| `127` | Preflight failed (`retry | cancel`) |
| `128` | `ENRICHER_FAILED` (`qwen3:4b-instruct` failed after chunk retry — `retry | cancel`) |

## Bundle Layout (`v3.5.0`)

- `plugin.json` — plugin manifest (`v3.5.0`)
- `mcp_config.json` — registers `monitor` and `context-enricher` MCP servers
- `context-enricher/server.mjs` — zero-dep stdio MCP server (`qwen3:4b-instruct`, `15 KB` NDJSON chunks, secret-file block, loopback default, cancellation, pre-Phase-2 unload)
- `monitor/` — read-only MCP App UI (`dist/monitor.html`), `server.mjs`, `lib/duo-reader.mjs`, `test/verify-mcp.mjs`
- `skills/opencode-duo/SKILL.md` — full `v3.5.0` operational protocol
- `skills/opencode-duo/references/templates.md` — artifact templates (`0`–`14`)
- `docs/opencode-duo-v3.5-flow.{mmd,drawio}` — active `v3.5.0` flow diagrams (`docs/archive/` holds earlier versions)
- `skills/opencode-duo/scripts/` — `opencode_runner.mjs`, `swarm_coordinator.mjs`, `ownership_guard.mjs`, `audit_validator.mjs`, `fallback_queue.mjs`, `worktree_manager.mjs`, `integration_gate.mjs`, `failover_controller.mjs`, `utils.mjs`
- Tests: `test_swarm.mjs`, `test_failover.mjs`, `monitor/test/verify-mcp.mjs`, and opt-in `test_live_cli.mjs`
