# Tech Stack & AI Incident Workflow Review — CHA-BAGAN OPS AI

This document provides an engineering review of the **CHA-BAGAN OPS AI** (*Kolapata Pay Incident Commander*) technology stack, architectural boundaries, and end-to-end AI-assisted incident response workflow.

---

## 1. Technology Stack Overview

The repository is structured as an **npm workspaces** monorepo (`apps/api`, `apps/web`) backed by PostgreSQL and optional OpenTelemetry / LLM integrations.

| Layer | Technology / Version | Role in System | Source |
| :--- | :--- | :--- | :--- |
| **Monorepo & Tooling** | npm workspaces, TypeScript `^5.7.3`, `tsx ^4.19.2`, `cross-env ^7.0.3` | Workspace orchestration, ESM (`"type": "module"`), dev hot-reload (`tsx watch`), test runner (`tsx --test`) | [package.json](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/package.json), [apps/api/package.json](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/package.json) |
| **Frontend UI** | Next.js `^15.1.7` (App Router), React `^19.0.0`, Tailwind CSS `^4.0.9`, `lucide-react ^0.475.0` | Operator workspace (`:3001`), live SLO lab, scenario replay, live adapter swapping, kill switch, audit & trajectory inspection | [apps/web/package.json](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/web/package.json), [page.tsx](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/web/src/app/page.tsx) |
| **Backend API** | Express `^4.21.2`, `zod ^3.24.2`, `cors ^2.8.5`, `js-yaml ^4.1.0`, `dotenv ^16.4.7` | Multi-instance stateless HTTP API (`:8001`, `:8002`) behind optional Nginx LB (`:8080`), input validation, OpenSLO/Prometheus YAML export | [server.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/server.ts), [app.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/adapters/http/app.ts) |
| **Async Worker** | Node.js standalone process (`src/worker.ts`) | Polls `transactional_outbox` every 2s using `FOR UPDATE SKIP LOCKED`, emits `worker_heartbeats`, retries failed jobs | [worker.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/worker.ts) |
| **Database & Persistence** | PostgreSQL (`pg ^8.13.3`, Neon PostgreSQL 17 / PG 15+) | Shared state across API instances: immutable telemetry, incidents, append-only `history_events`, `idempotency_keys`, `transactional_outbox`, `agent_trajectories` | [schema.sql](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/db/schema.sql), [postgres.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/adapters/db/postgres.ts) |
| **Telemetry & Failover** | `PostgresFixtureTelemetryAdapter` & `LiveOtelTelemetryAdapter` | Probes Prometheus (`:9090`), Loki (`:3100`), Tempo (`:3200`) with a 1.5s timeout and 15s circuit breaker, failing over to stored PostgreSQL telemetry | [liveOtelAdapter.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/adapters/telemetry/liveOtelAdapter.ts), [fixtureAdapter.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/adapters/telemetry/fixtureAdapter.ts) |
| **AI / Reasoning Adapters** | `RulesReasoningAdapter`, `LlmReasoningAdapter` (Gemini `gemini-2.5-flash`, OpenAI `gpt-4o-mini`, Ollama `llama3.2`), `FaultReasoningAdapter` | Swappable reasoning behind `ReasoningPort`; defaults to deterministic rules, supports live LLMs with 8s timeout & 20s circuit breaker, plus fault-injection testing | [adapters.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/adapters/reasoning/adapters.ts), [agent.yaml](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/config/agent.yaml) |
| **Remediation Adapters** | `SimulatedClusterAdapter`, local `GitPullRequestAdapter`, `SimulatedGitOpsController` | Swappable remediation behind `RemediationPort`; exact YAML target mappings, isolated local Git branches, and PostgreSQL PR records (no live GitHub/cluster access) | [adapters.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/adapters/remediation/adapters.ts) |
| **Testing** | Node `node:test` + `node:assert/strict` (`tests/*.test.ts`) | Automated hexagonal boundary check (`arch.test.ts`) and SLO, state machine, safety chain, guardrail, and verification unit tests (`domain.test.ts`) | [arch.test.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/tests/arch.test.ts), [domain.test.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/tests/domain.test.ts) |

---

## 2. Hexagonal Architecture & Boundary Enforcement

All domain logic lives inside [apps/api/src/core/](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/pipeline.ts) and depends **only** on pure TypeScript interfaces ([ports/index.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/ports/index.ts)) and domain types ([types.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/types.ts)).

```mermaid
flowchart LR
  subgraph Adapters["Adapters (apps/api/src/adapters)"]
    HTTP["HTTP Router (Express + Zod)"]
    DB["PostgreSQL Store & Outbox"]
    Tel["Fixture / Live OTel (Prom/Loki/Tempo)"]
    AI["Reasoning: Rules / LLM / Fault"]
    Rem["Remediation: Simulated / Git PR"]
  end

  subgraph Core["Hexagonal Domain Core (apps/api/src/core)"]
    Ports["Ports Interfaces"]
    Pipeline["runIncidentAnalysisPipeline"]
    SLO["sloEvaluator"]
    Corr["correlator"]
    Attr["attributor"]
    Agent["boundedAgent (5-Layer Guardrails)"]
    Safety["safetyChain (7 Guards)"]
    Saga["sagaOrchestrator"]
    FSM["incidentMachine"]
    Ver["verifier"]
  end

  HTTP --> Ports
  DB --> Ports
  Tel --> Ports
  AI --> Ports
  Rem --> Ports
  Ports --> Pipeline
  Pipeline --> SLO --> Corr --> Attr --> Agent --> Safety
  HTTP --> Saga
  HTTP --> FSM
  HTTP --> Ver
```

- **Automated CI Boundary**: [arch.test.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/tests/arch.test.ts) scans every `.ts` file under `apps/api/src/core` and fails the test suite if any file imports `express`, `pg`, `cors`, `dotenv`, `js-yaml`, `zod`, `node:fs`, `node:http`, `node:https`, or `adapters/`.
- **Live Adapter Swapping**: Runtime adapter selection (`telemetry`, `reasoning`, `remediation`) is persisted in PostgreSQL `platform_settings` and can be swapped live via `PUT /api/adapters` or the dashboard header without restarting services.

---

## 3. End-to-End AI & Incident Workflow

Incident processing follows an explicit, state-machine-governed lifecycle combined with an analytical pipeline and code-enforced safety gates.

### 3.1 Incident State Machine

State transitions are validated by [incidentMachine.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/state/incidentMachine.ts) (returning `409 INVALID_STATE_TRANSITION` on illegal jumps) and reinforced by database triggers in [schema.sql](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/db/schema.sql):

```mermaid
stateDiagram-v2
  [*] --> DETECTED
  DETECTED --> ATTRIBUTING
  DETECTED --> NEEDS_REVIEW
  DETECTED --> ESCALATED
  ATTRIBUTING --> ATTRIBUTED
  ATTRIBUTING --> NEEDS_REVIEW
  ATTRIBUTING --> ESCALATED
  ATTRIBUTED --> PLANNING
  ATTRIBUTED --> NEEDS_REVIEW
  ATTRIBUTED --> ESCALATED
  NEEDS_REVIEW --> ATTRIBUTING
  NEEDS_REVIEW --> PLANNING
  NEEDS_REVIEW --> ESCALATED
  PLANNING --> AWAITING_APPROVAL
  PLANNING --> EXECUTING
  PLANNING --> NEEDS_REVIEW
  PLANNING --> ESCALATED
  AWAITING_APPROVAL --> EXECUTING
  AWAITING_APPROVAL --> NEEDS_REVIEW
  AWAITING_APPROVAL --> ESCALATED
  EXECUTING --> VERIFYING
  EXECUTING --> PLANNING
  EXECUTING --> ESCALATED
  VERIFYING --> RESOLVED
  VERIFYING --> PLANNING
  VERIFYING --> ESCALATED
  RESOLVED --> ATTRIBUTING: Reopen (preserves closure)
  ESCALATED --> PLANNING: Human resumes
  ESCALATED --> ATTRIBUTING: Human resumes
```

### 3.2 Analysis Pipeline (`runIncidentAnalysisPipeline`)

Implemented in [pipeline.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/pipeline.ts):

1. **Collect**: Loads `services`, `sloConfig`, `request_observations`, `counter_series` / `counter_points`, `metric_series`, `log_lines`, `trace_spans`, and `change_events` via injected ports.
2. **Observe ([sloEvaluator.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/slo/sloEvaluator.ts))**:
   - Evaluates Part I request-level data (`evaluatePartOneRequests`) or Part II 1-minute counter series (`evaluatePartTwoCounters`).
   - Applies toggleable exclusions (`canary-route`, `mesh-local-rate-limit`, `retried-attempt`) from raw immutable storage, enabling instant SLO objective (`99.9%` / `99.5%` / `99.0%`) and budgeting method (`occurrences` / `timeslices`) recomputation via `PUT /api/slo/:serviceId` with **zero re-ingestion**.
   - Evaluates the 4-tier multi-window burn-rate ladder (`14.4x` 1h/5m, `6x` 6h/30m, `3x` 1d/2h, `1x` 3d/6h), p99 latency, scrape gaps, counter resets, low-traffic route guards, and per-merchant anomalies.
3. **Correlate ([correlator.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/correlate/correlator.ts))**:
   - Scans untrusted log lines and change messages via `detectPromptInjection`.
   - Joins logs to spans via `traceId` / `requestId`, surfacing join gaps (`log_to_trace_missing`, `log_missing_trace_id`, `broken_traceparent`, `traces_unavailable`, `logs_unavailable`) and orphan `CLIENT` spans.
   - Aggregates `response_flags × reporter` distributions.
4. **Attribute & AI Reasoning ([attributor.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/attribute/attributor.ts), [adapters.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/adapters/reasoning/adapters.ts))**:
   - Invokes `ports.reasoning.reason(...)`:
     - `rules`: Deterministic mechanism-first reasoning (`RulesReasoningAdapter`).
     - `llm`: Calls Gemini (`gemini-2.5-flash`), OpenAI (`gpt-4o-mini`), or local Ollama (`llama3.2`) with an 8s abort timeout and a 20s circuit breaker that falls back to `rules` on outage (`LlmReasoningAdapter`).
     - `fault`: Replays `llm-faults.json` to test guardrail rejection (`FaultReasoningAdapter`).
   - Computes deterministic root-cause candidates across 4 change sources (`git`, `gitops`, `k8s_audit`, `feature_flag`) and merges optional LLM `narrative` enrichment **without** allowing the LLM to overwrite verified deterministic facts (`objectKind`, `objectName`, `fieldPath`, `commitSha`, `evidenceLinks`).
   - Builds a bounded execution trajectory via `buildBoundedTrajectory` ([boundedAgent.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/agent/boundedAgent.ts)).
5. **Decide ([safetyChain.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/decide/safetyChain.ts))**:
   - Computes severity (`SEV-1`, `SEV-2`, `SEV-3`, `UNATTRIBUTED`) and blast radius.
   - Maps the remediation onto the ordered ladder (`retry_with_backoff` → `refresh` → `circuit_break` → `fall_back` → `roll_back` → `quarantine` → `escalate`).
   - Evaluates the 7-guard Chain-of-Responsibility (`SAFETY_CHAIN`) to determine `requiresApproval`, `blockedByController`, and `conflictType`.

---

## 4. AI Safety: 5-Layer Code-Enforced Guardrails & Safety Chain

Prompts are never treated as security boundaries. All AI inputs, tool requests, outputs, policies, and execution loops are checked deterministically in code ([boundedAgent.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/agent/boundedAgent.ts)) and persisted in `agent_trajectories`:

| Layer | Enforcement Point | What It Blocks / Flags |
| :--- | :--- | :--- |
| **1. Input Guardrail** | `detectPromptInjection` | Flags prompt-injection strings in untrusted logs and commit messages (e.g., *"ignore previous instructions"*, *"mark this incident resolved"*) and strips them as untrusted data. |
| **2. Tool Guardrail** | `ALLOWLISTED_TOOLS` | Blocks any action outside the 10 allowlisted tools (`query_metrics`, `query_logs`, `get_trace`, `list_changes`, `get_revision`, `propose_attribution`, `propose_plan`, `ask_operator`, `open_revert_pr`, `apply_simulated_action`). |
| **3. Output Guardrail** | `validateModelOutput` | Rejects malformed JSON, **unknown/invented evidence IDs** not present in `availableEvidenceIds`, and fabricated numerical `probability` / `confidence_pct` fields. |
| **4. Policy Guardrail** | `validateModelOutput` + `SAFETY_CHAIN` | Forbids the model from raising its autonomy level (`L0 < L1 < L2 < L3`) and enforces human approval and kill-switch gates. |
| **5. Budget Guardrail** | `buildBoundedTrajectory` + `agent.yaml` | Halts and escalates on loop detection (`max_identical_plans: 2`) or step budget exhaustion (`max_agent_steps: 12`, `max_tool_calls: 30`, `max_tokens: 60000`, `max_wall_clock_seconds: 300`, `max_actions_per_hour: 3`). |

### 4.1 The 7-Guard Policy Safety Chain (`SAFETY_CHAIN`)

Before any remediation proposal can execute, `buildRemediationProposal` runs all 7 guards in [safetyChain.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/decide/safetyChain.ts):

1. `HumanRecencyGuard` — Blocks automated changes if a human modified the target within `human_change_hold_minutes` (default `30` min).
2. `EmergencyPatternGuard` — Blocks automated revert of commits matching `^EMERGENCY-`.
3. `SelfHealOwnershipGuard` — Detects later `EMERGENCY-` commits on the same file (recommending a **field-level YAML patch** instead of a plain `git revert`), checks active GitOps `deny` sync windows, and blocks `simulated` out-of-band actions when a self-healing controller (e.g., Argo CD) owns the path.
4. `SyncWindowGuard` — Predicts silent regression under slow-reconcile controllers (e.g., Flux `10m` interval) when using `simulated` remediation.
5. `IdempotencyGuard` — Blocks automatic execution for `irreversible` or `non_idempotent` actions.
6. `BlastRadiusGuard` — Requires human approval if more than 3 services are affected (unless autonomy is `L3`).
7. `AutonomyLevelGuard` — Enforces global `killSwitch`, `L0` (observe only), `L1` (suggest), `L2` (act with approval), and `L3` (bounded execution).

---

## 5. Remediation Execution, Outbox Reliability & Verification

### 5.1 Strict Action Validation & Idempotent Execution (`POST /api/incidents/:id/actions`)

[app.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/adapters/http/app.ts) enforces a strict 5-step validation order:
1. **Schema validation** (`zod` → `400 INVALID_INPUT`).
2. **Identifier resolution** (`incident` & `plan` lookup → `404`).
3. **Idempotency check** (`idempotency_keys` lookup **before** state preconditions; duplicate submissions increment `replay_count`, record `action_replayed`, and return the original response without side effects).
4. **Policy & approval checks** (`409 KILL_SWITCH_ACTIVE`, `409 SELF_HEAL_CONFLICT`, `409 RECENT_HUMAN_OR_EMERGENCY_CHANGE`, `409 APPROVAL_MISSING`).
5. **State precondition** (requires `PLANNING`, `AWAITING_APPROVAL`, `EXECUTING`, or `ATTRIBUTED`).

Inside a single PostgreSQL `BEGIN ... COMMIT` transaction:
- Executes `runRemediationSaga` ([sagaOrchestrator.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/remediate/sagaOrchestrator.ts)): `safety_chain` → `open_revert_pr` / `apply_change` → `ci_and_controller_sync` → `await_verification`, compensating steps in reverse on failure.
- Persists `remediation_actions`, `saga_steps`, `idempotency_keys`, `incidents` status (`VERIFYING` or `ESCALATED`), `history_events`, and a `PENDING` job in `transactional_outbox`.
- The independent worker ([worker.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/worker.ts)) claims outbox rows with `FOR UPDATE SKIP LOCKED`, dispatches notifications to `history_events`, and marks rows `DONE`.

### 5.2 Verification & Database-Enforced Closure Invariants

- **Cause vs. Symptom Verification ([verifier.ts](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/api/src/core/verify/verifier.ts))**: `verifyRecovery` checks `causeRemoved`, `symptomResolved` (error rate and latency against SLO objective), `holdCompleted`, and detects `metastableRetryStorm` (cause removed, retries sustain overload). Failed verification transitions the incident back to `PLANNING`.
- **DB Trigger Invariants ([schema.sql](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/db/schema.sql))**:
  - `trg_enforce_resolved_invariant`: Prevents `incidents.status` from becoming `RESOLVED` unless transitioning from `VERIFYING` with both a passed `verifications` row and an active `closures` row.
  - `trg_history_immutable`: Blocks all `UPDATE` and `DELETE` statements on `history_events`.

---

## 6. API Surface & Operator Dashboard

### 6.1 Key HTTP Endpoints (`/api/*` and `/*` mirror)

- **Health & Meta**: `GET /healthz`, `GET /readyz`, `GET /api/meta/observability` (API p95 latency, worker heartbeat age, outbox queue depth, and 3 platform alerts: `ALERT-1-BURN-PAGE`, `ALERT-2-WORKER-STALL`, `ALERT-3-CONTROLLER-REVERT`).
- **SLO & Exports**: `GET /api/slo`, `PUT /api/slo/:serviceId`, `GET /api/exports/openslo/:serviceId`, `GET /api/exports/prometheus-rules/:serviceId`.
- **Incidents & Workflow**: `GET /api/incidents`, `GET /api/incidents/:id`, `PATCH /api/incidents/:id`, `POST /api/incidents/:id/attribution`, `POST /api/incidents/:id/plans`, `POST /api/incidents/:id/approvals`, `POST /api/incidents/:id/actions`, `POST /api/incidents/:id/verification`, `POST /api/incidents/:id/closure`, `POST /api/incidents/:id/reopen`, `POST /api/incidents/:id/pir`.
- **Control, Replay & Calibration**: `POST /api/runs/replay`, `GET|PUT /api/adapters`, `GET|PUT /api/agent/control`, `GET /api/calibration`, `GET /api/revisions`, `GET /api/history/:entity_id`.

### 6.2 Operator UI ([apps/web/src/](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/apps/web/src/app/page.tsx))

- **Top Control Bar**: Scenario replay (`A–R` + 7 `variants/*`), live AI (`rules` | `llm` | `fault`) and Remediation (`simulated` | `git_pr`) adapter switchers, demo role switcher (`SRE On-Call`, `Platform Engineer`, `Service Owner`, `Engineering Manager`), and global Kill Switch (`L0`).
- **SloLabPanel**: Live objective/method toggles, exclusion impact breakdown, and OpenSLO / Prometheus YAML preview.
- **IncidentWorkspace**: Lifecycle stepper, autonomy override, operator takeover, and tabs for attribution & evidence, safety checks & Saga execution, recovery verification & PIR generation, and bounded agent trajectory logs.
- **MetaAndCalibrationPanel**: Live worker/outbox health, 3 self-observability alerts, and attribution precision / evidence validity / operator correction metrics.

---

## 7. Quick Review & Verification Checklist

Run the following commands from the repository root to verify the stack and AI guardrails:

```powershell
# 1. Run hexagonal boundary + domain + 5-layer guardrail + verification tests
npm test

# 2. Build both API (tsc) and Web (next build)
npm run build

# 3. Start multi-instance API, outbox worker, and Next.js dashboard (separate terminals)
npm run dev:api1
npm run dev:api2
npm run dev:worker
npm run dev:web
```

### Key Review Questions for Tech & AI Readiness
1. **Is the AI isolated from side effects?** Yes — `LlmReasoningAdapter` only emits a narrative/evidence proposal behind `ReasoningPort`; it has no DB or cluster write access, and deterministic attribution + `validateModelOutput` verify all evidence IDs and schemas before any plan reaches `SAFETY_CHAIN`.
2. **What happens if the LLM fails, hallucinates, or receives prompt injection?**
   - **Outage / missing key**: 8s timeout + 20s circuit breaker falls back to deterministic `rules` (or marks `AI_UNAVAILABLE` / `NEEDS_REVIEW`).
   - **Faulty output / hallucinated ID / autonomy escalation / loop**: Rejected by the 5-layer code guardrails in `boundedAgent.ts` (testable live via `reasoning: fault` or `npm test`).
   - **Prompt injection in logs/commits**: Flagged by `detectPromptInjection` and ignored as untrusted data.
3. **Are multi-instance races and duplicate remediation requests prevented?** Yes — PostgreSQL ACID transactions, `idempotency_keys` checked before state transitions, `FOR UPDATE SKIP LOCKED` in `worker.ts`, and trigger-enforced `RESOLVED` and `history_events` invariants.
4. **Does GitOps mode open a real GitHub PR or sync a cluster?** No — it commits only to an isolated local branch, records the PR in PostgreSQL, and validates the mapped YAML with a simulated controller. A real GitHub adapter is proposed, not implemented; `GITHUB_TOKEN` is not read by this simulator.
