# CHA-BAGAN OPS AI — Kolapata Pay Incident Commander (R1–R17)

Built with **Next.js 15 (App Router)** + **Express (TypeScript, Hexagonal Architecture)** + **PostgreSQL (Neon)** covering **Part I (R1–R6, Scenarios A–H)** and **Part II (R7–R17, Scenarios I–R + Variants)**.

## Architecture & Why This Design Is Better Than Naive Starters
- **Hexagonal Architecture (`apps/api/src/core/`)**: Pure domain logic with zero imports of `express`, `pg`, `zod`, or LLM/telemetry SDKs, enforced by `tests/arch.test.ts`.
- **PostgreSQL ACID + `FOR UPDATE SKIP LOCKED` Outbox + Shared `idempotency_keys`**: Multiple Express API instances (`8001`, `8002`) behind Nginx (`8080`) share state, immutable `history_events` (DB trigger-enforced append-only), and outbox jobs with a separate worker (`src/worker.ts`).
- **Zero-Reingest Dynamic SLO Recompute**: Raw `request_observations` and 72h 1-minute `counter_points` stay immutable in Postgres; changing objective (`99.9% -> 99%`) or toggling exclusions recomputes all metrics and 4-tier burn rates instantaneously.
- **Mechanism-First Attribution + 5-Layer Code Guardrails**: Attributes via `response_flags x reporter` and 4-source change correlation (`git`, `gitops`, `k8s_audit`, `feature_flag`), ignoring prompt injections (`Scenario Q`) and rejecting faulty LLM outputs (`Scenario R`).

## Setup & Startup Commands

1. **Configure `.env`**:
   Copy `.env.example` to `.env` and set `DATABASE_URL` (PostgreSQL). Optionally set `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `OLLAMA_ENDPOINT` for live LLM reasoning (defaults cleanly to deterministic `rules` adapter).

2. **Install & Apply Schema**:
   ```bash
   npm install
   psql "$DATABASE_URL" -f db/schema.sql
   ```

3. **Seed All Scenarios (`A–R` + Variants)**:
   ```bash
   npm run seed
   ```

4. **Run Tests (Hexagonal Boundary + Domain + Guardrails)**:
   ```bash
   npm test
   ```

5. **Start Services (Multi-Instance API + Worker + Next.js UI)**:
   ```bash
   npm run dev:api1     # Express Instance 1 on :8001
   npm run dev:api2     # Express Instance 2 on :8002
   npm run dev:worker   # Independent Transactional Outbox Worker
   npm run dev:web      # Next.js Operator UI on :3001
   ```
   Optional R17 Nginx Load Balancer (`:8080` -> `8001`, `8002`):
   ```bash
   docker run --rm -p 8080:8080 -v "$PWD/../pset_final/stack/lb/nginx.conf:/etc/nginx/nginx.conf:ro" --add-host=host.docker.internal:host-gateway nginx:1.27.2-alpine
   ```

## Demo Roles & Data Reset
- Switch roles directly in the top bar: `SRE On-Call`, `Platform Engineer`, `Service Owner`, `Engineering Manager`.
- Replay/reset any scenario on demand via the UI **Replay** button (`POST /api/runs/replay`) or `npm run seed`.

## Known Limitations & Evidence Labelling
- Cluster mutations (`SimulatedClusterAdapter`) and Git PR creation (`GitPullRequestAdapter`) are simulated locally without touching a live Kubernetes cluster (per Section 3 out-of-scope rules).
- Live telemetry failover (`LiveOtelTelemetryAdapter`) probes Prometheus/Loki/Tempo (`:9090`, `:3100`, `:3200`) and fails over automatically to stored PostgreSQL telemetry when the local stack is offline.
