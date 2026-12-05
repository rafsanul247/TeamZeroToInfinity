# CHA-BAGAN OPS AI — Kolapata Pay Incident Commander (R1–R17)

Bounded agentic SRE incident commander for Kolapata Pay built with **TypeScript (strict)**, **@cha-bagan/contracts (Zod)**, **Next.js 15 (App Router + TanStack Query + React Flow + Recharts)**, **Express 4 (Hexagonal Architecture)**, **PostgreSQL**, and **HAProxy 3.0**.

> `Collect → Observe → Correlate → Attribute → Decide → Remediate → Verify → Learn`

---

## 1. Architecture & Why This Design Holds Up

- **Hexagonal Core (`apps/api/src/core/`)**: Pure TypeScript domain logic with zero imports of `express`, `pg`, `cors`, `dotenv`, `js-yaml`, `zod`, `node:fs`, `node:http(s)`, LLM SDKs, or `adapters/`, enforced in CI by `apps/api/tests/arch.test.ts`.
- **Shared Contracts (`packages/contracts/`)**: Single Zod source of truth for all HTTP DTOs, error codes, and `ModelReasoningJsonSchema`, verified at compile time against `core/types.ts` via `apps/api/src/adapters/http/contractCheck.ts`.
- **Stateless Multi-Instance API + PostgreSQL ACID + Outbox**: `api-1` (`:8001`) and `api-2` (`:8002`) share PostgreSQL state, append-only `history_events` (trigger-enforced), `idempotency_keys` (checked before state preconditions), and `transactional_outbox` drained via `FOR UPDATE SKIP LOCKED` by `apps/api/src/worker.ts`.
- **Zero-Reingest Dynamic SLO Recompute**: Raw `request_observations` and 72h 1-minute `counter_points` stay immutable in PostgreSQL; changing objective (`99.9% → 99.0%`), budgeting method (`occurrences` ↔ `timeslices`), or exclusions recomputes metrics and 4-tier burn rates instantaneously.
- **Fail-Closed Readiness**: `GET /readyz` probes PostgreSQL **and** audit-store writability (`503` if degraded), and `POST /api/incidents/:id/actions` refuses execution with `503 SERVICE_UNAVAILABLE` when dependencies fail.

---

## 2. AI Approach, Model & Guardrails

- **Model**: `gemini-3.8-flash` via the official `@google/genai` SDK (`3.7.0`), configured in `config/agent.yaml` (overridable via `GEMINI_MODEL`, `GEMINI_THINKING_LEVEL`, `LLM_TIMEOUT_SECONDS`).
  - Thinking levels: `low` for `log_classification` and UI `"Explain this"` (`POST /api/incidents/:id/explain`), `medium` for `attribution` and `commit_intent`. Deprecated sampling parameters (`temperature`, `topP`, `topK`) are omitted per Gemini 3.8 Flash migration guidelines.
  - Backup adapters: OpenAI (`gpt-4o-mini`) and local Ollama (`llama3.2`), plus deterministic `rules` and `fault` injection (`FaultReasoningAdapter`).
- **Inputs & Outputs**:
  - **Inputs**: SLO summary, up to 5 sampled logs, and up to 8 change events (explicitly marked untrusted data).
  - **Outputs**: Strictly parsed against `ModelReasoningJsonSchema` (`{"narrative": string, "evidence": string[]}`).
- **Where Rules (Not the Model) Decide**:
  - Deterministic `attributeRootCause` computes `objectKind`, `objectName`, `fieldPath`, `previousValue`, `currentValue`, `commitSha`, and `evidenceLinks`. **The LLM can enrich `narrative` only and never overwrites verified facts, severity, autonomy, or approval state.**
  - 7-guard `SAFETY_CHAIN` (`HumanRecencyGuard`, `EmergencyPatternGuard`, `SelfHealOwnershipGuard`, `SyncWindowGuard`, `IdempotencyGuard`, `BlastRadiusGuard`, `AutonomyLevelGuard`) runs deterministically in code.
- **5-Layer Code-Enforced Guardrails** (`apps/api/src/core/agent/boundedAgent.ts`):
  1. `input`: Flags prompt injections (`Scenario Q`) and ignores embedded instructions.
  2. `tool`: Allowlists only the 10 permitted tools (`ALLOWLISTED_TOOLS`).
  3. `output`: Rejects malformed JSON, invented evidence IDs not in store, and fabricated probability/confidence numbers (`Scenario R`).
  4. `policy`: Blocks model autonomy self-escalation (`L0 < L1 < L2 < L3`).
  5. `budget`: Halts loops (`max_identical_plans: 2`) and step exhaustion (`max_agent_steps: 12`).
- **Observed Limitation & Handling**:
  - *Observed*: When `LlmReasoningAdapter` runs without a configured `GEMINI_API_KEY`/`OPENAI_API_KEY`/`OLLAMA_ENDPOINT` (or during an API outage), it opens its 20s circuit breaker and emits `processingState: AI_UNAVAILABLE`, routing the incident to `NEEDS_REVIEW` while preserving all deterministic attribution facts and evidence links (verified in `apps/api/tests/reliability.test.ts` and displayed as *"AI unavailable — manual review"* in the UI).

---

## 3. Load Balancer (HAProxy) & Failover (R17)

- **Chosen Balancer**: **HAProxy `3.0-alpine`** (`infra/haproxy/haproxy.cfg`, `docker-compose.yml`) rather than open-source Nginx.
- **Active vs Passive Health Checks**: Open-source Nginx only supports **passive** checks (`max_fails`/`fail_timeout`) and does not actively poll `/readyz`. HAProxy runs **active** HTTP checks (`option httpchk GET /readyz`, `http-check expect status 200`, `inter 2s fall 2 rise 2`).
- **Configured Routing Bound**: An unhealthy or stopped API instance is removed within `inter × fall = 4s` (configured interval).
- **Evidence Labels**:
  - **Multi-instance readiness, cross-instance idempotency, and fail-closed `503` (`measured`)**: Verified directly against `api-1` (`:8001`), `api-2` (`:8002`), and degraded `api-3` (`:8003`) on Neon PostgreSQL (`docs/evidence/multi-instance-idempotency.json`).
  - **HAProxy container `:8080` failover (`implemented`)**: Config, Compose, and `scripts/lb-failover-check.ts` are implemented; Docker Desktop Linux engine was offline during verification, so run `npm run lb:up` and `npm run lb:failover-check` on a Docker-enabled host to generate `docs/evidence/lb-failover.json`.

---

## 4. Setup, Configuration & Startup Commands

1. **Configure `.env`**:
   Copy `.env.example` to `.env` and set `DATABASE_URL` (PostgreSQL). Optionally set `GEMINI_API_KEY` (or `OPENAI_API_KEY` / `OLLAMA_ENDPOINT`). Keep `NEXT_PUBLIC_API_URL=http://localhost:8080` when using HAProxy (or `http://localhost:8001` for direct single-instance access).

2. **Install, Build & Apply Schema**:
   ```powershell
   npm install
   psql "$env:DATABASE_URL" -f db/schema.sql
   npm run build
   ```

3. **Seed All Scenarios (`A–R` + 7 Variants)**:
   ```powershell
   npm run seed
   ```

4. **Verify Typecheck, Lint, Tests & Build**:
   ```powershell
   npm run typecheck
   npm run lint
   npm test
   npm run build
   ```

5. **Start Services (Multi-Instance API + Worker + HAProxy + Next.js UI)**:
   ```powershell
   npm run dev:api1     # Express Instance 1 on :8001 (X-Served-By: api-1)
   npm run dev:api2     # Express Instance 2 on :8002 (X-Served-By: api-2)
   npm run dev:worker   # Independent Transactional Outbox Worker
   npm run lb:up        # HAProxy Load Balancer on :8080 -> :8001, :8002
   npm run dev:web      # Next.js Operator UI on :3001
   ```
   To run the automated failover check:
   ```powershell
   npm run lb:failover-check
   ```

---

## 5. Demo Roles, Scenario Replay & Limitations

- **Demo Roles**: Switch in the top bar: `SRE On-Call`, `Platform Engineer`, `Service Owner`, `Engineering Manager`.
- **Replay / Reset**: Replay any scenario (`A–R` or `variants/*`) from the top bar **Scenarios** grid (`POST /api/runs/replay`) or run `npm run seed`.
- **Non-TS Tooling Exception**: `apps/web/postcss.config.mjs` remains `.mjs` as required by Next.js / Tailwind CSS PostCSS config loading.
- **Local GitOps Sandbox**: `GitPullRequestAdapter` validates exact object/field mappings in `config/gitops-targets.yaml`, creates an isolated local branch/commit with `simple-git`, and stores a local PR record in PostgreSQL. `SimulatedGitOpsController` validates the manifest only; no GitHub API or live cluster is contacted. Unknown targets/fields go to `NEEDS_REVIEW`. `GITHUB_TOKEN` is reserved for a proposed future GitHub adapter and is not read by this simulator.
- **Production Boundaries**: L3 cannot operate production infrastructure, and successful sandbox actions still require operator verification against real telemetry. The role selector is a demo persona, not authentication or authorization—do not expose this deployment publicly without adding an identity provider and server-side access control. `LiveOtelTelemetryAdapter` probes `:9090`/`:3100`/`:3200` and falls back to stored PostgreSQL telemetry when offline.
- **Docs**: Architecture & Rules of Evidence in [docs/ARCHITECTURE.md](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/docs/ARCHITECTURE.md), ADRs in [docs/adr/](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/docs/adr/ADR-001-hexagonal-architecture.md).
