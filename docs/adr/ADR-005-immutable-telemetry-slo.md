# ADR-005: Immutable Telemetry Storage for Zero-Reingest SLO Recompute

- **Status**: Accepted
- **Decision**: Store raw `request_observations` and 72h 1-minute `counter_points` in PostgreSQL without pre-filtering canary, rate-limit, or retry flags. `slo_configs` stores active objective, budgeting method (`occurrences` | `timeslices`), and exclusion rules.
- **Consequences**: Changing SLO objectives (`99.9% -> 99.0%`) or toggling exclusions via `PUT /api/slo/:serviceId` recomputes all metrics, 4-tier burn rates, exclusion waterfalls, and timeline buckets instantaneously without re-ingesting telemetry.
