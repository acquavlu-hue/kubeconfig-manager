import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { platform, target } from './desktop-target.mjs';

const built = resolve('src-tauri', process.env.CARGO_TARGET_DIR || 'target', target, 'release');
const bin = process.env.KCM_PACKAGE_ROOT ?? (platform === 'mac' ? join(built, 'bundle/macos/KubeContext.app/Contents/MacOS') : built);
const runtime = join(bin, platform === 'win' ? 'kcm-node.exe' : 'kcm-node');
const backend = process.env.KCM_PACKAGE_BACKEND ?? (platform === 'mac' && !process.env.KCM_PACKAGE_ROOT ? join(bin, '../Resources/backend.cjs') : join(bin, 'backend.cjs'));
const root = await realpath(await mkdtemp(join(tmpdir(), 'kcm-tauri-')));
const standard = join(root, 'config');
const env = { ...process.env, KCM_SETTINGS: join(root, 'settings.json'), KUBECONFIG: standard };
delete env.KCM_KUBECONFIG;

function request(operation, ...args) {
  return JSON.parse(execFileSync(runtime, [backend], { encoding: 'utf8', input: JSON.stringify({ operation, args }), env }));
}

function run(operation, ...args) {
  const reply = request(operation, ...args);
  assert.ok('data' in reply, reply.error);
  return reply.data;
}

try {
  assert.equal(run('get-theme'), 'system');
  assert.equal(run('set-theme', 'dark'), 'dark');
  assert.equal(run('get-theme'), 'dark');
  assert.equal(run('snapshot').exists, false);
  const added = run('add', { name: 'standard-dev', server: 'https://example.invalid', token: 'private-smoke-token' });
  assert.deepEqual(added.added, ['standard-dev']);
  const before = await readFile(standard, 'utf8');
  const folder = join(root, 'tenant');
  await mkdir(folder);
  const path = join(folder, 'config.yaml');
  await writeFile(path, before);
  const state = run('add-folder', 'Acme', folder, true);
  const context = state.contexts.find(context => context.folderName === 'Acme');
  assert.ok(context);
  assert.ok(!JSON.stringify(state).includes('private-smoke-token'));
  const switched = run('use', context.id);
  assert.equal(switched.activePath, path);
  assert.equal(await readFile(standard, 'utf8'), before);
  const current = execFileSync(runtime, ['dist/cli.mjs', 'current'], { encoding: 'utf8', env }).trim();
  assert.equal(current, 'standard-dev');
  const session = run('prepare-session', { contextId: context.id, kind: 'shell', namespace: 'smoke-session' });
  try {
    assert.equal(session.kind, 'shell');
    assert.equal(session.namespace, 'smoke-session');
    assert.equal(session.env.KUBECONFIG, session.configPath);
    assert.notEqual(session.configPath, path);
    assert.match(await readFile(session.configPath, 'utf8'), /smoke-session/);
    assert.equal(await readFile(standard, 'utf8'), before);
  } finally { await rm(session.directory, { recursive: true, force: true }); }
  assert.match(request('unknown').error, /Operazione sconosciuta/);
  console.log('Smoke desktop superato con il runtime incluso e la CLI condivisa.');
} finally {
  await rm(root, { recursive: true, force: true });
}
