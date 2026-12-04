import { RemediationExecutionRequest, RemediationExecutionResult, RemediationPort } from '../../core/ports/index.js';

export class SimulatedClusterAdapter implements RemediationPort {
  async execute(req: RemediationExecutionRequest): Promise<RemediationExecutionResult> {
    if (req.dryRun) {
      return {
        executed: true,
        adapterUsed: 'simulated',
        beforeState: { target: req.target, value: req.arguments.from_value },
        afterState: { target: req.target, value: req.arguments.to_value, dryRun: true },
        note: `Dry-run simulated patch on ${req.target} (${req.arguments.field}: ${req.arguments.from_value} -> ${req.arguments.to_value})`,
      };
    }
    return {
      executed: true,
      adapterUsed: 'simulated',
      beforeState: { target: req.target, field: req.arguments.field, value: req.arguments.from_value },
      afterState: { target: req.target, field: req.arguments.field, value: req.arguments.to_value },
      note: `Applied simulated cluster update to ${req.target} (${req.arguments.field} = ${req.arguments.to_value})`,
    };
  }
}

export class GitPullRequestAdapter implements RemediationPort {
  async execute(req: RemediationExecutionRequest): Promise<RemediationExecutionResult> {
    const prNumber = `PR-${Math.floor(400 + (req.idempotencyKey.length * 17) % 500)}`;
    const isFieldPatch = Boolean(req.arguments.field_level_patch);
    return {
      executed: true,
      adapterUsed: 'git_pr',
      prNumber,
      beforeState: { target: req.target, field: req.arguments.field, value: req.arguments.from_value },
      afterState: {
        target: req.target,
        field: req.arguments.field,
        value: req.arguments.to_value,
        prNumber,
        strategy: isFieldPatch ? 'field_level_yaml_patch' : 'git_revert_pr',
      },
      note: isFieldPatch
        ? `Opened ${prNumber} in infra/mesh with field-level YAML patch (${req.arguments.field}: ${req.arguments.from_value} -> ${req.arguments.to_value}), preserving later EMERGENCY commits.`
        : `Opened ${prNumber} in infra/mesh reverting ${req.arguments.field} to ${req.arguments.to_value}.`,
    };
  }
}
