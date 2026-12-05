import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { simpleGit } from 'simple-git';
import yaml from 'js-yaml';
import { RemediationExecutionRequest, RemediationExecutionResult, RemediationPort } from '../../core/ports/index.js';
import {
  getFieldValue,
  loadGitOpsTargetConfig,
  resolveGitOpsTarget,
  resolveWithin,
  WORKSPACE_ROOT,
} from './gitopsConfig.js';
import { SimulatedGitOpsController } from './simulatedGitOpsController.js';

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
  constructor(
    private readonly options: {
      workspaceRoot?: string;
      configPath?: string;
    } = {}
  ) {}

  async execute(req: RemediationExecutionRequest): Promise<RemediationExecutionResult> {
    const config = loadGitOpsTargetConfig(this.options.configPath);
    const mapping = resolveGitOpsTarget(req.target, config);
    const beforeValue = req.arguments['from_value'];
    const afterValue = req.arguments['to_value'];
    const beforeText = beforeValue === undefined || beforeValue === null ? '' : String(beforeValue);
    const afterText = afterValue === undefined || afterValue === null ? '' : String(afterValue);
    const beforeState = { target: req.target, field: req.arguments['field'], value: beforeText };

    if (!mapping) {
      return this.needsReview(beforeState, `No GitOps target mapping exists for ${req.target}.`);
    }
    if (req.arguments['field'] !== mapping.field_path || !beforeText || !afterText) {
      return this.needsReview(
        beforeState,
        `Action field/value does not match the validated mapping for ${req.target}.`
      );
    }

    const workspaceRoot = this.options.workspaceRoot ?? WORKSPACE_ROOT;
    const repoPath = resolveWithin(workspaceRoot, mapping.repo);
    const manifestRelativePath = path.resolve(repoPath, mapping.file_path);
    if (!manifestRelativePath.startsWith(`${repoPath}${path.sep}`)) {
      return this.needsReview(beforeState, 'Mapped manifest path escapes its repository directory.');
    }

    const sourceGit = simpleGit(repoPath);
    if (!(await sourceGit.checkIsRepo())) {
      throw new Error(`Configured GitOps repository is not a Git repository: ${repoPath}`);
    }
    const gitRoot = path.resolve(await sourceGit.revparse(['--show-toplevel']));
    const relativeManifestPath = path.relative(gitRoot, manifestRelativePath);
    if (!relativeManifestPath || relativeManifestPath.startsWith('..') || path.isAbsolute(relativeManifestPath)) {
      return this.needsReview(beforeState, 'Mapped manifest is outside the configured Git repository.');
    }
    const gitManifestPath = relativeManifestPath.split(path.sep).join('/');
    const currentBranch = (await sourceGit.branchLocal()).current || 'HEAD';
    const baseRevision = await sourceGit.revparse(['HEAD']);
    const idempotencyDigest = crypto.createHash('sha256').update(req.idempotencyKey).digest('hex').slice(0, 12);
    const prNumber = `LPR-${idempotencyDigest.toUpperCase()}`;
    const branchName = `sandbox/${prNumber.toLowerCase()}`;
    const existingBranches = await sourceGit.branchLocal();
    const branchExists = existingBranches.all.includes(branchName);
    const worktreeParent = await fs.mkdtemp(path.join(os.tmpdir(), 'cha-bagan-gitops-'));
    const worktreePath = path.join(worktreeParent, 'repo');
    let worktreeAdded = false;

    try {
      if (branchExists) {
        await sourceGit.raw(['worktree', 'add', worktreePath, branchName]);
      } else {
        await sourceGit.raw(['worktree', 'add', '--detach', worktreePath, baseRevision]);
      }
      worktreeAdded = true;

      const branchRepoPath = resolveWithin(worktreePath, mapping.repo);
      const branchManifestPath = resolveWithin(branchRepoPath, mapping.file_path);
      const manifestText = await fs.readFile(branchManifestPath, 'utf8');
      let document: unknown;
      try {
        document = yaml.load(manifestText);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return this.needsReview(beforeState, `Mapped manifest contains invalid YAML: ${detail}`);
      }
      if (!this.matchesResource(document, mapping.object_kind, mapping.object_name)) {
        return this.needsReview(beforeState, 'Manifest kind/name does not match the configured GitOps target.');
      }

      const currentValue = getFieldValue(document, mapping.yaml_field_path);
      if (currentValue === undefined) {
        return this.needsReview(beforeState, `Mapped YAML field ${mapping.yaml_field_path} does not exist.`);
      }
      if (String(currentValue) !== beforeText && String(currentValue) !== afterText) {
        return this.needsReview(
          beforeState,
          `Manifest value changed from the planned value (${beforeText}) to ${String(currentValue)}; review required.`
        );
      }

      if (String(currentValue) !== afterText) {
        const fieldError = this.setMappedField(document, mapping.yaml_field_path, currentValue, afterText);
        if (fieldError) return this.needsReview(beforeState, fieldError);
        await fs.writeFile(branchManifestPath, yaml.dump(document, { lineWidth: -1, noRefs: true }), 'utf8');

        const branchGit = simpleGit(worktreePath);
        if (!branchExists) await branchGit.checkoutLocalBranch(branchName);
        await branchGit.add([gitManifestPath]);
        await branchGit.raw([
          '-c',
          'user.name=CHA-BAGAN OPS Simulator',
          '-c',
          'user.email=cha-bagan-ops@localhost',
          'commit',
          '-m',
          `Sandbox GitOps change for ${req.target}`,
        ]);
      }

      const branchGit = simpleGit(worktreePath);
      const commitSha = await branchGit.revparse(['HEAD']);
      const controllerResult = await new SimulatedGitOpsController(this.options.configPath).reconcile({
        target: req.target,
        repoPath: branchRepoPath,
        manifestPath: branchManifestPath,
        expectedValue: afterText,
      });
      const pullRequest = {
        id: prNumber,
        repository: mapping.repo,
        filePath: mapping.file_path,
        baseBranch: currentBranch,
        branchName,
        commitSha,
        objectKind: mapping.object_kind,
        objectName: mapping.object_name,
        fieldPath: mapping.field_path,
        beforeValue: beforeText,
        afterValue: afterText,
        controllerOwner: controllerResult.controllerOwner,
        controllerStatus: controllerResult.status,
      };
      const afterState = {
        target: req.target,
        field: mapping.field_path,
        value: afterText,
        pullRequest,
        simulatedController: controllerResult,
      };
      const note = `${prNumber} recorded locally on ${branchName}; ${controllerResult.note} No GitHub API or live cluster was contacted.`;

      return {
        executed: controllerResult.status === 'SIMULATED_SYNCED',
        adapterUsed: 'git_pr',
        beforeState,
        afterState,
        requiresReview: controllerResult.status === 'NEEDS_REVIEW',
        prNumber,
        pullRequest,
        note,
      };
    } finally {
      if (worktreeAdded) await sourceGit.raw(['worktree', 'remove', '--force', worktreePath]);
      await fs.rm(worktreeParent, { recursive: true, force: true });
    }
  }

  private needsReview(beforeState: Record<string, unknown>, note: string): RemediationExecutionResult {
    return {
      executed: false,
      adapterUsed: 'git_pr',
      beforeState,
      afterState: { ...beforeState, needsReview: true },
      requiresReview: true,
      note,
    };
  }

  private matchesResource(document: unknown, objectKind: string, objectName: string): boolean {
    if (typeof document !== 'object' || document === null || Array.isArray(document)) return false;
    const resource = document as Record<string, unknown>;
    const metadata = resource['metadata'];
    return (
      resource['kind'] === objectKind &&
      typeof metadata === 'object' &&
      metadata !== null &&
      !Array.isArray(metadata) &&
      (metadata as Record<string, unknown>)['name'] === objectName
    );
  }

  private setMappedField(document: unknown, fieldPath: string, currentValue: unknown, nextValue: string): string | undefined {
    if (typeof document !== 'object' || document === null || Array.isArray(document)) {
      return 'Configured GitOps manifest must contain a YAML object; review required.';
    }
    const segments = fieldPath.split('.');
    let cursor = document as Record<string, unknown>;
    for (const segment of segments.slice(0, -1)) {
      const child = cursor[segment];
      if (typeof child !== 'object' || child === null || Array.isArray(child)) {
        return `Mapped YAML path is not an object at ${segment}; review required.`;
      }
      cursor = child as Record<string, unknown>;
    }
    const leaf = segments[segments.length - 1];
    if (!leaf || !(leaf in cursor)) {
      return `Mapped YAML field ${fieldPath} does not exist; review required.`;
    }

    if (typeof currentValue === 'number') {
      const numericValue = Number(nextValue);
      if (!Number.isFinite(numericValue)) return `Expected a numeric value for ${fieldPath}; review required.`;
      cursor[leaf] = numericValue;
    } else if (typeof currentValue === 'boolean') {
      if (nextValue !== 'true' && nextValue !== 'false') {
        return `Expected a boolean value for ${fieldPath}; review required.`;
      }
      cursor[leaf] = nextValue === 'true';
    } else if (typeof currentValue === 'string') {
      cursor[leaf] = nextValue;
    } else {
      return `Unsupported YAML scalar type for ${fieldPath}; review required.`;
    }
    return undefined;
  }
}
