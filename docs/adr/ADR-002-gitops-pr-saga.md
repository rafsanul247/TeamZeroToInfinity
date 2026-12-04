# ADR-002: Field-Level GitOps PR Saga vs Out-of-Band Patching

- **Status**: Accepted
- **Decision**: Self-healing controllers (Argo CD / Flux) revert out-of-band patches within seconds or minutes, causing flapping or silent regressions. `SelfHealOwnershipGuard` and `SyncWindowGuard` block out-of-band `simulated` execution unless an explicit `deny` sync window is active. Remediation runs through `GitPullRequestAdapter` as a compensable Saga (`safety_chain -> open_revert_pr -> ci_and_controller_sync -> await_verification`) using **field-level YAML patching** so later `EMERGENCY-` commits on the same file are preserved (`gitops-revert-conflict`).
- **Consequences**: Every remediation step has an explicit compensation command and avoids fighting the GitOps controller.
