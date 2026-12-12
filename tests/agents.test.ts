import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, delimiter, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { parse, stringify } from 'yaml';
import { applicableClusterRoles, verifyAgentRules, verifyDiscoveryRole } from '../src/core/agent-policy';
import { shellQuote } from '../src/shared/shell-quote';

const adminToken = 'fixture-admin-secret';
const agentToken = 'fixture-temporary-agent-token';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'kcm-agent-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'admin.yaml');
  const settings = join(root, 'settings.json');
  const log = join(root, 'requests.jsonl');
  const bin = join(root, 'bin');
  await mkdir(bin);
  const yaml = stringify({ apiVersion: 'v1', kind: 'Config', 'current-context': 'other',
    clusters: [{ name: 'test', cluster: { server: 'https://test.invalid:6443' } }],
    users: [{ name: 'admin', user: { token: adminToken } }],
    contexts: [{ name: 'source', context: { cluster: 'test', user: 'admin', namespace: 'default' } },
      { name: 'other', context: { cluster: 'test', user: 'admin' } }],
  });
  await writeFile(config, yaml);
  await writeFile(settings, '{}');
  const stub = join(root, 'kubectl.cjs');
  await writeFile(stub, `
const fs = require('node:fs');
const args = process.argv.slice(2);
const config = fs.readFileSync(args[1], 'utf8');
const command = args[5];
const resource = args[6];
const object = args.includes('--filename=-') ? JSON.parse(fs.readFileSync(0, 'utf8')) : null;
const usingAgent = object?.kind === 'SelfSubjectRulesReview';
if (usingAgent && process.env.KUBERC !== 'off') process.exit(2);
if (usingAgent ? (!config.includes('${agentToken}') || config.includes('${adminToken}')) : !config.includes('${adminToken}')) process.exit(2);
fs.appendFileSync(process.env.TEST_AGENT_LOG, JSON.stringify({command, resource, object}) + '\\n');
const policy = process.env.TEST_AGENT_POLICY;
const discovery = { nonResourceURLs: ['/.well-known/openid-configuration', '/.well-known/openid-configuration/', '/openid/v1/jwks', '/openid/v1/jwks/'], verbs: ['get'] };
if (command === 'get') {
  const items = resource.startsWith('clusterrolebindings') ? [{roleRef:{kind:'ClusterRole',name:policy === 'inherited' ? 'edit' : 'system:service-account-issuer-discovery'},subjects:[{kind:'Group',name:'system:serviceaccounts'}]}] : [];
  console.log(JSON.stringify(resource.startsWith('clusterroles.') ? {rules: [discovery]} : {items}));
} else if (command === 'create' && resource === 'token') {
  console.log(JSON.stringify({status:{token:'${agentToken}',expirationTimestamp:new Date(Date.now()+900000).toISOString()}}));
} else if (usingAgent) {
  console.log(JSON.stringify({status:{incomplete:false,nonResourceRules:[discovery],resourceRules:[{apiGroups:[''],resources:['pods'],verbs:policy==='excess' ? ['get','delete'] : ['get','list','watch']}]}}));
} else if (command === 'delete' && policy === 'pending' && args.includes('--wait=true')) {
  process.exit(1);
} else if (command !== 'delete' && command !== 'create') process.exit(2);
`);
  await writeFile(join(bin, 'kubectl'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(stub)} "$@"\n`, { mode: 0o700 });
  function cli(args: string[], policy = '', input?: string) {
    return spawnSync(process.execPath, ['--import', 'tsx', resolve('src/cli.ts'), ...args], { encoding: 'utf8', input,
      env: { ...process.env, KCM_SETTINGS: settings, KCM_KUBECONFIG: config, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
        TEST_AGENT_LOG: log, TEST_AGENT_POLICY: policy, AWS_SECRET_ACCESS_KEY: adminToken } });
  }
  async function requests() { return (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)); }
  return { cli, requests, config, yaml, settings, root };
}

test('agent create exports isolated expiring credentials, agent shell uses a clean environment, and revoke removes the identity', { skip: process.platform === 'win32' }, async t => {
  const { cli, requests, config, yaml, settings, root } = await fixture(t);
  const tenant = join(root, 'tenant');
  await mkdir(tenant);
  const tenantConfig = join(tenant, 'config.yaml');
  await writeFile(tenantConfig, yaml);
  assert.equal(cli(['folder', 'add', 'Originale', tenant]).status, 0);
  const before = await readFile(settings, 'utf8');
  const result = cli(['agent', 'create', '--context', 'source', '--folder', 'Originale', '--namespace', 'team', '--duration', '15', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(adminToken) && !result.stdout.includes(agentToken));
  const profile = JSON.parse(result.stdout);
  const kubeconfig = parse(await readFile(profile.configPath, 'utf8'));
  assert.equal(kubeconfig.contexts[0].context.namespace, 'team');
  assert.deepEqual(kubeconfig.users, [{ name: profile.id, user: { token: agentToken } }]);
  assert.equal(kubeconfig['current-context'], profile.id);
  assert.equal((await stat(profile.configPath)).mode & 0o777, 0o600);
  assert.equal((await stat(join(profile.configPath, '..'))).mode & 0o777, 0o700);
  assert.ok(Date.parse(profile.expiresAt) > Date.now());
  const created = (await requests()).filter(request => request.object).map(request => request.object);
  assert.deepEqual(created.map(object => object.kind), ['ServiceAccount', 'Role', 'RoleBinding', 'SelfSubjectRulesReview']);
  assert.equal(created[0].automountServiceAccountToken, false);
  assert.equal(created[2].subjects[0].name, profile.id);
  for (const rule of created[1].rules) {
    assert.ok(rule.verbs.every((verb: string) => ['get', 'list', 'watch'].includes(verb)));
    assert.ok(rule.resources.every((resource: string) => !['*', 'secrets', 'pods/exec', 'pods/portforward'].includes(resource)));
  }
  const shell = cli(['agent', 'shell', profile.id, '--shell', 'bash'], '', 'printf "CHECK:%s|%s|%s\\n" "$HOME" "$KUBECONFIG" "${AWS_SECRET_ACCESS_KEY-unset}"\nexit\n');
  assert.equal(shell.status, 0, shell.stderr);
  const output = /CHECK:(.+)\|(.+)\|unset/.exec(shell.stdout);
  assert.ok(output, shell.stdout);
  assert.equal(output[2], join(output[1], 'config'));
  await assert.rejects(stat(output[2]), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(cli(['agent', 'list', '--json']).stdout), [profile]);
  assert.equal(await readFile(settings, 'utf8'), before);
  assert.match(cli(['agent', 'revoke', profile.id, '--context', 'source', '--folder', 'Standard']).stderr, /file e il contesto/);
  assert.equal(cli(['folder', 'remove', 'Originale']).status, 0);
  assert.equal(cli(['folder', 'add', 'Ricollegata', tenant]).status, 0);
  const relinked = await readFile(settings, 'utf8');
  const revoke = ['agent', 'revoke', profile.id, '--context', 'source', '--folder', 'Ricollegata'];
  assert.equal(cli(revoke, 'pending').status, 1);
  assert.deepEqual(JSON.parse(cli(['agent', 'list', '--json']).stdout), [profile]);
  assert.equal(cli(revoke).status, 0);
  await assert.rejects(stat(profile.configPath), { code: 'ENOENT' });
  assert.equal(await readFile(config, 'utf8'), yaml);
  assert.equal(await readFile(tenantConfig, 'utf8'), yaml);
  assert.equal(await readFile(settings, 'utf8'), relinked);
});

test('inherited permissions block creation; excessive effective permissions trigger rollback', { skip: process.platform === 'win32' }, async t => {
  const { cli, requests } = await fixture(t);
  const args = ['agent', 'create', '--context', 'source', '--namespace', 'team'];
  const inherited = cli(args, 'inherited');
  assert.equal(inherited.status, 1);
  assert.match(inherited.stderr, /ClusterRoleBinding aggiuntivo/);
  assert.ok((await requests()).every(request => request.command === 'get'));
  const excessive = cli(args, 'excess');
  assert.equal(excessive.status, 1);
  assert.match(excessive.stderr, /permessi aggiuntivi/);
  assert.equal((await requests()).filter(request => request.command === 'delete').length, 3);
  assert.deepEqual(JSON.parse(cli(['agent', 'list', '--json']).stdout), []);
});

test('published identities reject incomplete review rules, privileged defaults and namespaced service-account bindings', () => {
  assert.throws(() => verifyAgentRules({ status: { incomplete: true } }), /verifica completa/);
  assert.throws(() => verifyDiscoveryRole({ rules: [{ apiGroups: [''], resources: ['pods'], verbs: ['get'] }] }), /permessi aggiuntivi/);
  assert.throws(() => applicableClusterRoles({ items: [] }, { items: [{ metadata: { name: 'extra', namespace: 'team' },
    subjects: [{ kind: 'ServiceAccount', name: 'identity' }], roleRef: { kind: 'Role', name: 'write' } }] }, 'identity', 'team'), /RoleBinding aggiuntivo/);
});
