# ADR-001: Hexagonal Architecture with Shared Contract Verification

- **Status**: Accepted
- **Decision**: Keep all SLO math, correlation, mechanism-first attribution, 7-guard Chain-of-Responsibility safety gates, Saga orchestration, state machine, and 5-layer agent guardrails inside `apps/api/src/core/` with zero imports of `express`, `pg`, `cors`, `dotenv`, `js-yaml`, `zod`, `node:fs`, `node:http(s)`, LLM SDKs, or `adapters/`. Share HTTP/model schemas across `apps/api/src/adapters/` and `apps/web/` via `packages/contracts`, while verifying assignability between `@cha-bagan/contracts` and `core/types.ts` at compile time in `apps/api/src/adapters/http/contractCheck.ts`.
- **Consequences**: `apps/api/tests/arch.test.ts` enforces the core boundary in CI, and adapters can be swapped live via `PUT /api/adapters` without touching domain logic.
