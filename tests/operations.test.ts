import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse, stringify } from 'yaml';
import { expectedChecksum, hashFile, installTool, listTools, resolveTool, selectTool, toolAsset, toolVersion } from '../src/core/tools';
import { prepareOperation, quickArguments } from '../src/core/operations';
import { KubeconfigManager } from '../src/core/kubeconfig';
import { readSettings, updateSettings } from '../src/core/settings';
import type { SessionRequest } from '../src/shared/operations';
import type { WorkspaceContext } from '../src/shared/types';

let root: string;
const originalEnvironment = { KCM_SETTINGS: process.env.KCM_SETTINGS, KCM_TOOLS_DIR: process.env.KCM_TOOLS_DIR };
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'kcm-operations-'));
  process.env.KCM_SETTINGS = join(root, 'settings.json'); process.env.KCM_TOOLS_DIR = join(root, 'tools');
});
after(async () => {
  for (const [name, value] of Object.entries(originalEnvironment)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  await rm(root, { recursive: true, force: true });
});
async function installFake(name: 'kubectl' | 'k9s', version: string) {
  const directory = join(root, 'tools', name, version);
  await mkdir(directory, { recursive: true });
  const file = join(directory, `${name}${process.platform === 'win32' ? '.exe' : ''}`);
  await writeFile(file, 'fixture binary', { mode: 0o700 });
  await writeFile(join(directory, 'installation.json'), JSON.stringify({ name, version, platform: process.platform, arch: process.arch, binarySha256: await hashFile(file) }));
  await selectTool(name, version);
  return file;
}
async function fixture(): Promise<WorkspaceContext> {
  const filePath = join(root, 'source.yaml');
  await writeFile(filePath, stringify({ apiVersion: 'v1', kind: 'Config',
    clusters: [{ name: 'cluster', cluster: { server: 'https://example.invalid' } }], users: [{ name: 'user', user: { token: 'PRIVATE-TOKEN' } }],
    contexts: [{ name: 'prod', context: { cluster: 'cluster', user: 'user', namespace: 'original' } }, { name: 'other', context: { cluster: 'cluster' } }],
    'current-context': 'other' }));
  return { id: 'exact-context-id', name: 'prod', folderId: 'acme', folderName: 'Acme', filePath, relativePath: 'source.yaml', namespace: 'original', cluster: 'cluster', user: 'user', server: 'https://example.invalid' };
}
test('tool assets select official binaries for all supported OS/architecture pairs; versions cannot escape installation directories', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) for (const arch of ['arm64', 'x64'] as const) {
    const kubectl = toolAsset('kubectl', '1.35.0', platform, arch);
    const k9s = toolAsset('k9s', 'v0.50.0', platform, arch);
    assert.match(kubectl.url, /^https:\/\/dl.k8s.io\/release\/v1.35.0\/bin\//);
    assert.match(k9s.url, /^https:\/\/github.com\/derailed\/k9s\/releases\/download\/v0.50.0\//);
    assert.equal(k9s.filename.endsWith('.zip'), platform === 'win32');
    assert.equal(k9s.filename.includes('amd64'), arch === 'x64');
  }
  for (const invalid of ['../../etc', 'latest/../', 'v1.2.3-rc.1', '--help', 'v1.2.3\n']) assert.throws(() => toolVersion(invalid));
  assert.throws(() => toolAsset('k9s', '1.2.3', 'linux', 'ia32'), /non supportati/);
});
test('checksum extraction uses exact filenames and rejects missing or malformed checksums', () => {
  const hash = 'a'.repeat(64);
  assert.equal(expectedChecksum(hash.toUpperCase()), hash);
  assert.equal(expectedChecksum(`${hash}  k9s_Darwin_arm64.tar.gz\n`, 'k9s_Darwin_arm64.tar.gz'), hash);
  assert.throws(() => expectedChecksum(`${hash}  other.tar.gz`, 'k9s.tar.gz'));
  assert.throws(() => expectedChecksum('bad'));
});
test('a failed checksum never activates a tool or leaves an executable; verified install is atomic and retains its license', async t => {
  const binary = Buffer.from('downloaded fixture binary');
  const hash = createHash('sha256').update(binary).digest('hex');
  let wrong = true;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('.sha256')) return new Response(wrong ? '0'.repeat(64) : hash);
    if (url.endsWith('/LICENSE')) return new Response('Apache License fixture');
    return new Response(binary);
  });
  await assert.rejects(installTool('kubectl', 'v1.35.1'), /Checksum non valido/);
  assert.equal((await readSettings()).tools?.kubectl, undefined);
  assert.equal((await readdir(join(root, 'tools', 'kubectl'))).some(name => name.startsWith('.download') || name === 'v1.35.1'), false);
  wrong = false;
  await installTool('kubectl', 'v1.35.1');
  const executable = await resolveTool('kubectl');
  assert.equal(await readFile(executable, 'utf8'), binary.toString());
  assert.equal(await readFile(join(root, 'tools', 'kubectl', 'v1.35.1', 'LICENSE.txt'), 'utf8'), 'Apache License fixture');
  await writeFile(executable, 'tampered');
  await assert.rejects(resolveTool('kubectl'), /modificata/);
});
test('quick actions accept only consultation commands and reject argument injection', () => {
  const request: SessionRequest = { contextId: 'id', kind: 'command', action: 'resources', resource: 'pods' };
  assert.deepEqual(quickArguments(request), ['get', 'pods', '-o', 'wide']);
  assert.deepEqual(quickArguments({ ...request, action: 'events' }), ['get', 'events', '--sort-by=.metadata.creationTimestamp']);
  assert.deepEqual(quickArguments({ ...request, action: 'logs', name: 'api-123', container: 'web', tail: 300, follow: true }), ['logs', 'api-123', '--tail=300', '--timestamps=true', '--container', 'web', '--follow=true']);
  assert.throws(() => quickArguments({ ...request, action: 'delete' as never }));
  assert.throws(() => quickArguments({ ...request, action: 'describe', name: '--kubeconfig=/tmp/other' }));
  assert.throws(() => quickArguments({ ...request, resource: 'pods; rm -rf /' }));
  assert.throws(() => quickArguments({ ...request, action: 'logs', name: 'api', tail: -1 }));
  assert.throws(() => quickArguments({ ...request, action: 'top', resource: 'secrets' }));
});
test('k9s defaults to readonly, full access is explicit, simultaneous sessions and namespace changes preserve source and shared settings', async () => {
  await installFake('kubectl', 'v1.35.2'); const binary = await installFake('k9s', 'v0.50.0');
  const context = await fixture();
  const original = await readFile(context.filePath, 'utf8');
  const settings = await readSettings();
  const one = await prepareOperation(context, { contextId: context.id, kind: 'k9s', namespace: 'payments' });
  const two = await prepareOperation(context, { contextId: context.id, kind: 'k9s', fullAccess: true });
  try {
    assert.equal(one.executable, binary); assert.ok(one.args.includes('--readonly')); assert.equal(one.readOnly, true);
    assert.equal(two.args.includes('--readonly'), false); assert.equal(two.readOnly, false);
    assert.ok(one.args.includes(one.configPath)); assert.ok(one.args.includes('payments'));
    assert.notEqual(one.configPath, two.configPath);
    assert.notEqual(one.env.K9S_CONFIG_DIR, two.env.K9S_CONFIG_DIR);
    const isolated = parse(await readFile(one.configPath, 'utf8'));
    assert.equal(isolated.contexts.length, 1); assert.equal(isolated.contexts[0].context.namespace, 'payments');
    await new KubeconfigManager(one.configPath).namespace(context.name, 'changed');
    assert.equal((await new KubeconfigManager(two.configPath).snapshot()).contexts[0].namespace, 'original');
    assert.equal(await readFile(context.filePath, 'utf8'), original);
    assert.deepEqual(await readSettings(), settings);
    // Selecting a newer binary cannot redirect the already prepared session.
    await installFake('k9s', 'v0.50.1'); assert.equal(one.executable, binary);
    assert.equal((await listTools()).find(tool => tool.name === 'k9s')!.installed.length, 2);
  } finally { await one.cleanup(); await two.cleanup(); }
  await assert.rejects(access(one.directory));
});
test('missing tools and invalid namespaces fail before a session is started', async () => {
  const context = await fixture();
  await assert.rejects(prepareOperation(context, { contextId: context.id, kind: 'shell', namespace: '--other' }), /Namespace/);
  await updateSettings(settings => { delete settings.tools; });
  await assert.rejects(prepareOperation(context, { contextId: context.id, kind: 'k9s' }), /non installato/);
});
