# C4 Architecture & Rules of Evidence — CHA-BAGAN OPS AI

## 1. C4 Context & Container Diagram

```mermaid
flowchart TB
  Operator["SRE / Platform Engineer / Service Owner / Manager (Browser)"]
  Web["Next.js 15 App Router UI (:3001) + @cha-bagan/contracts"]
  LB["HAProxy 3.0 Load Balancer (:8080, active /readyz inter 2s fall 2)"]
  API1["Express API Instance 1 (:8001, X-Served-By: api-1)"]
  API2["Express API Instance 2 (:8002, X-Served-By: api-2)"]
  Worker["Outbox Worker Process (FOR UPDATE SKIP LOCKED)"]
  DB[("Neon PostgreSQL: Telemetry, Incidents, Immutable History, Outbox, Idempotency")]
  OTel["OTel Stack (Prometheus :9090, Loki :3100, Tempo :3200) + Failover"]
  LLM["Reasoning Port: Rules / Gemini 3.8 Flash (@google/genai) / OpenAI / Ollama / Fault"]

  Operator --> Web
  Web -->|"API calls (:8080)"| LB
  Web -.->|"Direct per-instance /readyz probes"| API1
  Web -.->|"Direct per-instance /readyz probes"| API2
  LB --> API1
  LB --> API2
  API1 --> DB
  API2 --> DB
  Worker --> DB
  API1 --> OTel
  API2 --> OTel
  API1 --> LLM
  API2 --> LLM
```

## 2. Rules of Evidence

- **Environment**: Windows, Node `v24.13.1`, npm `11.8.0`, Next.js `15.1.7` (build `15.5.29`), Express `4.21.2`, Neon PostgreSQL (TLS), `fixtures/` (`A–R` + 7 `variants/*`).
- **Evidence Labels**:
  - **Implemented**:
    - Strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `exactOptionalPropertyTypes`, ESLint `no-explicit-any`), `@cha-bagan/contracts` shared Zod schemas + compile-time assignability checks.
    - Hexagonal domain core (`apps/api/src/core/`), 5-layer code guardrails, 7-guard safety chain, compensable Saga, state machine, PostgreSQL triggers (`trg_enforce_resolved_invariant`, `trg_history_immutable`).
    - Gemini 3.8 Flash (`gemini-3.8-flash`) integration via `@google/genai@3.7.0` with `thinkingLevel` (`low`/`medium`), `config/agent.yaml` config, Zod `ModelReasoningJsonSchema` output validation, and bounded `"Explain this"` UI endpoint.
    - Command Center & Incident Detail UI (8-stage flow rail, React Flow + dagre causal graph, exclusion waterfall, two-window burn gauge, timeline, budget ring, safety strip, verify/close, trajectory scrubber, light/dark + EN/বাংলা toggle).
    - HAProxy active-check configuration (`infra/haproxy/haproxy.cfg`, `docker-compose.yml`) and `scripts/lb-failover-check.ts`. *(Labeled `implemented` rather than `measured` for the container hop because the Docker Desktop Linux engine daemon was offline during verification.)*
  - **Simulated**:
    - Kubernetes cluster mutations (`SimulatedClusterAdapter`) and local GitOps branch/DB PR records (`GitPullRequestAdapter` + `SimulatedGitOpsController`); no live cluster or GitHub request.
    - Fixture telemetry replay (`fixtures/`) with automatic failover probing on Prometheus/Loki/Tempo (`LiveOtelTelemetryAdapter`).
  - **Measured**:
    - `npm run typecheck`, `npm run lint`, `npm test` (10/10 tests passing), and `npm run build` all verified passing on this workspace.
    - Multi-instance Express API (`api-1` on `:8001`, `api-2` on `:8002`, and degraded `api-3` with `SIMULATE_AUDIT_UNAVAILABLE=true`) verified live against Neon PostgreSQL: `/readyz` returned `200` with `X-Served-By: api-1` / `api-2` and `503` on degraded `api-3`; Action #1 executed on `api-1` (`replayed: false`), Action #2 with the same `idempotency_key` replayed on `api-2` (`replayed: true`), and Action #3 on `api-3` refused with `503 SERVICE_UNAVAILABLE` ([multi-instance-idempotency.json](file:///r:/MU%20Hackathon%202026/cha-bagan-ops/docs/evidence/multi-instance-idempotency.json)).
- **Limitations**:
  - Docker Desktop daemon was not running in the verification environment (`//./pipe/dockerDesktopLinuxEngine` unavailable), so HAProxy container `:8080` failover timing could not be measured live and must be run with `npm run lb:up` + `npm run lb:failover-check` once Docker Desktop is started.
  - When no `GEMINI_API_KEY`, `OPENAI_API_KEY`, or reachable `OLLAMA_ENDPOINT` is configured, `LlmReasoningAdapter` marks `processingState: AI_UNAVAILABLE` and falls back to deterministic attribution + `NEEDS_REVIEW`.
