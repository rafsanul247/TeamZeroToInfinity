import fs from 'node:fs/promises';
import path from 'node:path';
import yaml from 'js-yaml';
import {
  getFieldValue,
  loadGitOpsTargetConfig,
  resolveGitOpsTarget,
  resolveWithin,
} from './gitopsConfig.js';

export interface SimulatedGitOpsSyncResult {
  status: 'SIMULATED_SYNCED' | 'NEEDS_REVIEW';
  controllerOwner: string;
  note: string;
}

export class SimulatedGitOpsController {
  constructor(private readonly configPath?: string) {}

  async reconcile(input: {
    target: string;
    repoPath: string;
    manifestPath: string;
    expectedValue: string;
  }): Promise<SimulatedGitOpsSyncResult> {
    const config = loadGitOpsTargetConfig(this.configPath);
    const mapping = resolveGitOpsTarget(input.target, config);
    if (!mapping) {
      return {
        status: 'NEEDS_REVIEW',
        controllerOwner: 'unmapped',
        note: `No GitOps target mapping exists for ${input.target}.`,
      };
    }

    const expectedRepoPath = resolveWithin(input.repoPath, mapping.file_path);
    if (path.resolve(input.manifestPath) !== expectedRepoPath) {
      return {
        status: 'NEEDS_REVIEW',
        controllerOwner: mapping.controller_owner,
        note: 'Manifest path does not match the validated target mapping.',
      };
    }

    const document = yaml.load(await fs.readFile(input.manifestPath, 'utf8'));
    if (
      typeof document !== 'object' ||
      document === null ||
      Array.isArray(document) ||
      (document as Record<string, unknown>)['kind'] !== mapping.object_kind
    ) {
      return {
        status: 'NEEDS_REVIEW',
        controllerOwner: mapping.controller_owner,
        note: 'Manifest kind does not match the validated target mapping.',
      };
    }

    const metadata = (document as Record<string, unknown>)['metadata'];
    const name =
      typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
        ? (metadata as Record<string, unknown>)['name']
        : undefined;
    if (name !== mapping.object_name) {
      return {
        status: 'NEEDS_REVIEW',
        controllerOwner: mapping.controller_owner,
        note: 'Manifest name does not match the validated target mapping.',
      };
    }

    const currentValue = getFieldValue(document, mapping.yaml_field_path);
    if (String(currentValue) !== input.expectedValue) {
      return {
        status: 'NEEDS_REVIEW',
        controllerOwner: mapping.controller_owner,
        note: `Manifest field ${mapping.yaml_field_path} does not match the requested value.`,
      };
    }

    return {
      status: 'SIMULATED_SYNCED',
      controllerOwner: mapping.controller_owner,
      note: `Validated ${mapping.object_kind}/${mapping.object_name} for ${mapping.controller_owner}; no live controller was contacted.`,
    };
  }
}
