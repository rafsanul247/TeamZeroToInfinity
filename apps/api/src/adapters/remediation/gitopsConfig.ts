import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { z } from 'zod';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE_ROOT = path.resolve(moduleDir, '../../../../../');

const targetSchema = z.object({
  object_kind: z.string().min(1),
  object_name: z.string().min(1),
  repo: z.string().min(1),
  file_path: z.string().min(1),
  field_path: z.string().min(1),
  yaml_field_path: z.string().min(1),
  controller_owner: z.string().min(1),
});

const targetConfigSchema = z.object({ targets: z.array(targetSchema).min(1) }).superRefine((config, ctx) => {
  const keys = new Set<string>();
  for (const [index, target] of config.targets.entries()) {
    const key = `${target.object_kind}/${target.object_name}`;
    if (keys.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targets', index],
        message: `Duplicate target mapping: ${key}`,
      });
    }
    keys.add(key);

    for (const [field, value] of [
      ['repo', target.repo],
      ['file_path', target.file_path],
    ] as const) {
      if (!isSafeRelativePath(value)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['targets', index, field],
          message: 'Path must be relative and cannot escape its configured root',
        });
      }
    }

    for (const fieldPath of [target.field_path, target.yaml_field_path]) {
      if (fieldPath.split('.').some((part) => !part || ['__proto__', 'prototype', 'constructor'].includes(part))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['targets', index],
          message: 'Field paths must contain safe, non-empty object keys',
        });
      }
    }
  }
});

export type GitOpsTarget = z.infer<typeof targetSchema>;
export type GitOpsTargetConfig = z.infer<typeof targetConfigSchema>;

export function isSafeRelativePath(value: string): boolean {
  return (
    !path.isAbsolute(value) &&
    !path.win32.isAbsolute(value) &&
    !value.split(/[\\/]/).some((part) => part === '..' || part === '.')
  );
}

export function loadGitOpsTargetConfig(configPath?: string): GitOpsTargetConfig {
  const configuredPath = configPath ?? process.env.GITOPS_TARGETS_CONFIG ?? 'config/gitops-targets.yaml';
  const resolvedPath = path.isAbsolute(configuredPath)
    ? configuredPath
    : path.resolve(WORKSPACE_ROOT, configuredPath);
  const rawConfig = yaml.load(fs.readFileSync(resolvedPath, 'utf8'));
  const parsed = targetConfigSchema.safeParse(rawConfig);
  if (!parsed.success) {
    throw new Error(`Invalid GitOps target config at ${resolvedPath}: ${parsed.error.message}`);
  }
  return parsed.data;
}

export function resolveGitOpsTarget(target: string, config: GitOpsTargetConfig): GitOpsTarget | undefined {
  const separator = target.indexOf('/');
  if (separator <= 0 || separator === target.length - 1) return undefined;
  const objectKind = target.slice(0, separator);
  const objectName = target.slice(separator + 1);
  return config.targets.find((entry) => entry.object_kind === objectKind && entry.object_name === objectName);
}

export function resolveWithin(root: string, relativePath: string): string {
  if (!isSafeRelativePath(relativePath)) {
    throw new Error(`Unsafe relative path: ${relativePath}`);
  }
  const resolvedRoot = path.resolve(root);
  const resolvedPath = path.resolve(resolvedRoot, relativePath);
  if (!resolvedPath.startsWith(`${resolvedRoot}${path.sep}`) && resolvedPath !== resolvedRoot) {
    throw new Error(`Path escapes configured root: ${relativePath}`);
  }
  return resolvedPath;
}

export function getFieldValue(document: unknown, fieldPath: string): unknown {
  let current = document;
  for (const segment of fieldPath.split('.')) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}
