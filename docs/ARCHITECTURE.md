# C4 Architecture & Rules of Evidence — CHA-BAGAN OPS AI

## C4 Context & Container Diagram

```mermaid
flowchart TB
  SRE["SRE / Platform Engineer / Service Owner / Manager (Next.js UI :3001)"]
  LB["Local Load Balancer (Nginx :8080)"]
  API1["Express API Instance 1 (:8001)"]
  API2["Express API Instance 2 (:8002)"]
  Worker["Outbox Worker Process (FOR UPDATE SKIP LOCKED)"]
  DB[("Neon PostgreSQL: Telemetry, Incidents, Immutable History, Outbox, Idempotency")]
  OTel["OTel Stack (Collector :4317/4318, Prometheus :9090, Loki :3100, Tempo :3200)"]
  LLM["Reasoning Port: Rules / Gemini / Ollama / Fault Adapter"]

  SRE --> LB
  LB --> API1
  LB --> API2
  API1 --> DB
  API2 --> DB
  Worker --> DB
  API1 --> OTel
  API2 --> OTel
  API1 --> LLM
```

## Rules of Evidence (Section 14D)
- **Environment**: Windows, Node v24.13.1, Next.js 15, Express 4, Neon PostgreSQL 17, `pset_final/fixtures/` (seed `20261203`).
- **Implemented vs Simulated**:
  - **Implemented**: Hexagonal domain core, PostgreSQL schema & immutable triggers, multi-instance Express API, outbox worker, 5-layer code guardrails, Next.js operator dashboard, automated architecture & domain unit tests.
  - **Simulated**: Kubernetes cluster & GitHub PR creation (`SimulatedClusterAdapter`, `GitPullRequestAdapter`), and deterministic fixture replay alongside live Prometheus/Loki/Tempo failover probes.
