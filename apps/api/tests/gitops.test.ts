import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { simpleGit } from 'simple-git';
import { GitPullRequestAdapter } from '../src/adapters/remediation/adapters.js';
import { loadGitOpsTargetConfig } from '../src/adapters/remediation/gitopsConfig.js';

const FIELD_PATH = 'trafficPolicy.connectionPool.tcp.maxConnections';
const TARGET = 'DestinationRule/ledger-service';
const MANIFEST_PATH = 'infra/mesh/destination-rules/ledger-service.yaml';

async function createGitOpsFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cha-bagan-gitops-test-'));
  const configPath = path.join(root, 'config', 'gitops-targets.yaml');
  const manifestPath = path.join(root, MANIFEST_PATH);
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.mkdir(path.dirname(manifestPath), { recursive: true });
  await fs.writeFile(
    configPath,
    `targets:
  - object_kind: DestinationRule
    object_name: ledger-service
    repo: infra/mesh
    file_path: destination-rules/ledger-service.yaml
    field_path: ${FIELD_PATH}
    yaml_field_path: spec.${FIELD_PATH}
    controller_owner: argocd
`,
    'utf8'
  );
  await fs.writeFile(
    manifestPath,
    `apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: ledger-service
spec:
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 20
`,
    'utf8'
  );

  const git = simpleGit(root);
  await git.init();
  await git.addConfig('user.name', 'GitOps test');
  await git.addConfig('user.email', 'gitops-test@localhost');
  await git.add(['config/gitops-targets.yaml', MANIFEST_PATH]);
  await git.commit('Add GitOps fixture');

  return { root, configPath, manifestPath };
}

function request(overrides: { target?: string; field?: string; toValue?: string } = {}) {
  return {
    incidentId: 'INC-G',
    planId: 'PLAN-G',
    actionId: 'ACT-G',
    actionType: 'open_revert_pr',
    target: overrides.target ?? TARGET,
    arguments: {
      field: overrides.field ?? FIELD_PATH,
      from_value: '20',
      to_value: overrides.toValue ?? '200',
    },
    dryRun: false,
    idempotencyKey: `gitops-${overrides.target ?? TARGET}-${overrides.field ?? FIELD_PATH}`,
  };
}

test('GitOps target config is Zod-validated and unique', async (t) => {
  const fixture = await createGitOpsFixture();
  t.after(async () => fs.rm(fixture.root, { recursive: true, force: true }));

  const config = loadGitOpsTargetConfig(fixture.configPath);
  assert.equal(config.targets.length, 1);
  assert.equal(config.targets[0]?.controller_owner, 'argocd');
});

test('GitPullRequestAdapter creates an isolated local branch and validates simulated sync', async (t) => {
  const fixture = await createGitOpsFixture();
  t.after(async () => fs.rm(fixture.root, { recursive: true, force: true }));

  const sourceGit = simpleGit(fixture.root);
  const startingBranch = (await sourceGit.branchLocal()).current;
  const adapter = new GitPullRequestAdapter({ workspaceRoot: fixture.root, configPath: fixture.configPath });
  const result = await adapter.execute(request());

  assert.equal(result.executed, true);
  assert.equal(result.adapterUsed, 'git_pr');
  assert.equal(result.pullRequest?.controllerStatus, 'SIMULATED_SYNCED');
  assert.equal(result.pullRequest?.controllerOwner, 'argocd');
  assert.ok(result.pullRequest?.commitSha);
  assert.notEqual(result.pullRequest?.branchName, startingBranch);

  const branchManifest = await sourceGit.raw([
    'show',
    `${result.pullRequest?.branchName}:${MANIFEST_PATH}`,
  ]);
  assert.match(branchManifest, /maxConnections: 200/);
  assert.match(await fs.readFile(fixture.manifestPath, 'utf8'), /maxConnections: 20/);
  assert.equal((await sourceGit.branchLocal()).current, startingBranch);
});

test('unknown GitOps targets and field mismatches fail closed for human review', async (t) => {
  const fixture = await createGitOpsFixture();
  t.after(async () => fs.rm(fixture.root, { recursive: true, force: true }));

  const adapter = new GitPullRequestAdapter({ workspaceRoot: fixture.root, configPath: fixture.configPath });
  const unknown = await adapter.execute(request({ target: 'ExternalDependency/ledger-postgres-db' }));
  assert.equal(unknown.executed, false);
  assert.equal(unknown.requiresReview, true);
  assert.equal(unknown.pullRequest, undefined);

  const wrongField = await adapter.execute(request({ field: 'trafficPolicy.connectionPool.tcp.maxPendingRequests' }));
  assert.equal(wrongField.executed, false);
  assert.equal(wrongField.requiresReview, true);
  assert.equal(wrongField.pullRequest, undefined);
});

test('malformed YAML and invalid scalar changes require human review', async (t) => {
  const fixture = await createGitOpsFixture();
  t.after(async () => fs.rm(fixture.root, { recursive: true, force: true }));

  const git = simpleGit(fixture.root);
  const adapter = new GitPullRequestAdapter({ workspaceRoot: fixture.root, configPath: fixture.configPath });
  const invalidScalar = await adapter.execute(request({ toValue: 'not-a-number' }));
  assert.equal(invalidScalar.executed, false);
  assert.equal(invalidScalar.requiresReview, true);
  assert.match(invalidScalar.note, /Expected a numeric value/);

  await fs.writeFile(fixture.manifestPath, 'kind: [invalid YAML\n', 'utf8');
  await git.add([MANIFEST_PATH]);
  await git.commit('Introduce malformed manifest for test');

  const malformedYaml = await adapter.execute(request({ toValue: '200' }));
  assert.equal(malformedYaml.executed, false);
  assert.equal(malformedYaml.requiresReview, true);
  assert.match(malformedYaml.note, /invalid YAML/i);
});
