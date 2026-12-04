# Architecture Decision Records (ADRs) — CHA-BAGAN OPS AI

## ADR-001: Hexagonal Architecture (Ports & Adapters) with Automated Boundary Enforcement
- **Decision**: Place all SLO math, correlation, mechanism-first attribution, Chain-of-Responsibility safety gates, Saga orchestration, State Machine, and agent guardrails inside `apps/api/src/core/` with zero imports of `express`, `pg`, `zod`, LLM SDKs, or telemetry clients.
- **Consequences**: Adapters (`postgres.ts`, `fixtureAdapter.ts`, `liveOtelAdapter.ts`, `llm/rules/fault` reasoning, `simulated/git_pr` remediation) can be swapped live by configuration (`PUT /api/adapters`). `tests/arch.test.ts` fails CI if `core/` violates the boundary.

## ADR-002: Avoiding Fighting the GitOps Controller (Field-Level PR Saga vs Out-of-Band Patch)
- **Decision**: Self-healing controllers (Argo CD / Flux) revert out-of-band `kubectl` / simulated patches within 30s (or silently after 10m in Flux), creating flapping loops. Our `SelfHealOwnershipGuard` & `SyncWindowGuard` block out-of-band execution unless a `deny` sync window is active (`gitops-sync-window`). Remediation runs through `GitPullRequestAdapter` as a Saga (`safety_chain -> open_revert_pr -> ci_and_controller_sync -> await_verification`) using **field-level YAML patching** so later `EMERGENCY-` commits on the same file are never reverted (`gitops-revert-conflict`).
- **Consequences**: Every remediation is compensable in reverse if CI or sync fails.

## ADR-003: Code-Enforced Guardrails Outside the Model
- **Decision**: A prompt is never treated as a guardrail. Untrusted inputs (logs, commits, span attributes) pass an input injection detector (`Scenario Q`). Model output passes JSON schema parsing, DB existence checking of every cited evidence ID, an allowlisted tool gate, an immutable Policy Safety Chain, and a per-incident step/loop budget (`Scenario R`).
- **Consequences**: Faulty or prompt-injected LLM responses cannot fabricate evidence, escalate autonomy, or enter infinite action loops.

## ADR-004: PostgreSQL Shared Store with Transactional Outbox & Idempotency Keys (R17)
- **Decision**: Run >=2 Express API instances behind Nginx (`stack/lb/nginx.conf`) and an independent Worker process (`src/worker.ts`). State transitions, `history_events` (immutable via DB trigger), `idempotency_keys`, and `transactional_outbox` rows commit in a single PostgreSQL ACID transaction. The worker claims jobs with `FOR UPDATE SKIP LOCKED`.
- **Consequences**: Killing any API instance or the worker mid-incident loses zero decisions and guarantees at-most-once side effects on retries.

## ADR-005: Immutable Telemetry Storage for Zero-Reingest SLO Recompute
- **Decision**: Store raw `request_observations` and 72h 1-minute `counter_points` without pre-filtering canary, rate-limit, or retry flags. `slo_configs` lives in PostgreSQL + `config/slo.yaml`.
- **Consequences**: Changing the objective (`99.9% -> 99%`) or toggling exclusions recomputes indicators, 4-tier burn rates, and budget consumption instantaneously from stored data.
