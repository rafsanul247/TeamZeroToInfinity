# ADR-004: PostgreSQL Shared Store, Outbox Worker, and Idempotency-First Validation

- **Status**: Accepted
- **Decision**: Multiple stateless Express API instances (`api-1`, `api-2`) share state in PostgreSQL. `POST /api/incidents/:id/actions` validates in strict order: `field -> fail-closed dependency check & identifier resolution -> idempotency_keys -> policy/approval -> state precondition`. Execution, `saga_steps`, `idempotency_keys`, `history_events` (append-only via `trg_history_immutable`), and `transactional_outbox` commit in one ACID transaction. An independent worker claims outbox jobs with `FOR UPDATE SKIP LOCKED`.
- **Consequences**: Killing an API instance or stopping the worker mid-incident loses zero decisions and guarantees at-most-once side effects on retries.
