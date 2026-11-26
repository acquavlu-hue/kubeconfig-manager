import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, realpath, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { shellQuote } from '../src/shared/shell-quote';

let root: string;
before(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'kcm-cli-'))); });
after(async () => { await rm(root, { recursive: true, force: true }); });
function cli(args: string[], input?: string, extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--import', 'tsx', resolve('src/cli.ts'), ...args], {
    encoding: 'utf8', input,
    env: { ...process.env, KCM_KUBECONFIG: join(root, 'config'), KCM_SETTINGS: join(root, 'settings.json'), ...extraEnv },
  });
}

test('CLI k9s and inspect use managed binaries, explicit isolation and readonly defaults; propagate exit codes', { skip: process.platform === 'win32' }, async () => {
  const settingsPath = join(root, 'operations-settings.json');
  const source = join(root, 'operations-config');
  const tools = join(root, 'managed-tools');
  await writeFile(source, 'apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster:\n    server: https://example.invalid\ncontexts:\n- name: prod\n  context:\n    cluster: c\n    namespace: original\ncurrent-context: prod\n');
  const before = await readFile(source, 'utf8');
  const binary = '#!/bin/sh\nprintf "SESSION:%s\\n" "$KUBECONFIG"\nprintf "ARG:%s\\n" "$@"\nexit 19\n';
  for (const name of ['kubectl', 'k9s']) {
    const directory = join(tools, name, 'v1.0.0'); await mkdir(directory, { recursive: true });
    await writeFile(join(directory, name), binary, { mode: 0o700 });
    await writeFile(join(directory, 'installation.json'), JSON.stringify({ name, version: 'v1.0.0', platform: process.platform, arch: process.arch, binarySha256: createHash('sha256').update(binary).digest('hex') }));
  }
  const settings = JSON.stringify({ tools: { kubectl: 'v1.0.0', k9s: 'v1.0.0' } });
  await writeFile(settingsPath, settings);
  const env = { KCM_SETTINGS: settingsPath, KCM_TOOLS_DIR: tools };
  const run = (args: string[]) => cli([...args, '--kubeconfig', source], undefined, env);
  const readonly = run(['k9s', 'prod', '--namespace', 'payments']);
  assert.equal(readonly.status, 19, readonly.stderr);
  assert.match(readonly.stdout, /ARG:--readonly\n/); assert.match(readonly.stdout, /ARG:payments\n/);
  assert.equal(readonly.stdout.includes(`ARG:${source}`), false);
  const path = readonly.stdout.split('\n').find(line => line.startsWith('SESSION:'))!.slice(8);
  await assert.rejects(access(path));
  const full = run(['k9s', 'prod', '--full-access']);
  assert.equal(full.status, 19, full.stderr); assert.equal(full.stdout.includes('--readonly'), false);
  const logs = run(['inspect', 'prod', '--action', 'logs', '--name', 'api-123', '--container', 'web', '--follow']);
  assert.equal(logs.status, 19, logs.stderr); assert.match(logs.stdout, /ARG:logs\n/); assert.match(logs.stdout, /ARG:--follow=true/);
  assert.equal(run(['inspect', 'prod', '--action', 'delete']).status, 1);
  assert.equal(await readFile(source, 'utf8'), before);
  assert.equal(await readFile(settingsPath, 'utf8'), settings);
  const listed = cli(['tools', 'list', '--json'], undefined, env);
  assert.equal(listed.status, 0, listed.stderr); assert.equal(JSON.parse(listed.stdout)[0].installed.length, 1);
});
test('CLI lifecycle: add through stdin, list, use, namespace and no token in output', async () => {
  const added = cli(['add', 'test with spaces', '--server', 'https://example.com', '--token-stdin', '--json'], 'SECRET-STDIN\n');
  assert.equal(added.status, 0, added.stderr); assert.equal(added.stdout.includes('SECRET-STDIN'), false);
  assert.deepEqual(JSON.parse(added.stdout).added, ['test with spaces']);
  const listed = cli(['list', '--json']); assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).current, '');
  assert.equal(listed.stdout.includes('SECRET-STDIN'), false);
  const used = cli(['use', 'test with spaces']); assert.equal(used.status, 0, used.stderr);
  assert.equal(cli(['current']).stdout.trim(), 'test with spaces');
  assert.equal(cli(['namespace', 'payments']).status, 0);
  assert.equal(parse(await readFile(join(root, 'config'), 'utf8')).users[0].user.token, 'SECRET-STDIN');
  assert.equal(JSON.parse(cli(['list', '--json']).stdout).contexts[0].namespace, 'payments');
});
test('CLI errors use nonzero exit codes and --kubeconfig overrides environment', () => {
  assert.equal(cli(['use', 'missing']).status, 1);
  assert.equal(cli(['invalid']).status, 1);
  assert.equal(cli(['path', '--kubeconfig', join(root, 'explicit')]).stdout.trim(), join(root, 'explicit'));
  assert.equal(cli(['list'], undefined, { KCM_KUBECONFIG: '', KUBECONFIG: `first${delimiter}second` }).status, 1);
});

test('CLI current fails for a context removed from the selected file', async () => {
  const path = join(root, 'stale-current');
  await writeFile(path, 'apiVersion: v1\nkind: Config\ncurrent-context: removed\n');
  const current = cli(['current', '--kubeconfig', path, '--json']);
  assert.equal(current.status, 1);
  assert.deepEqual(JSON.parse(current.stdout), { current: '', path });
  const shared = cli(['current', '--json'], undefined, { KCM_KUBECONFIG: path });
  assert.equal(shared.status, 1);
  assert.equal(JSON.parse(shared.stdout).current, '');
});

test('CLI shell rejects a temporary root that kubectl would split into several files', { skip: process.platform === 'win32' }, async () => {
  const temporary = join(root, `wrong${delimiter}temporary`);
  const path = join(root, 'shell-config');
  await mkdir(temporary);
  const added = cli(['add', 'isolated', '--server', 'https://example.com', '--kubeconfig', path]);
  assert.equal(added.status, 0, added.stderr);
  const result = cli(['shell', 'isolated', '--kubeconfig', path, '--shell', 'bash'], 'exit\n', { TMPDIR: temporary });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /separatore di KUBECONFIG/);
});
test('CLI imports and completion commands work', async () => {
  await writeFile(join(root, 'source'), 'apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster:\n    server: https://c.example.com\nusers: []\ncontexts:\n- name: c\n  context:\n    cluster: c\n');
  const imported = cli(['import', join(root, 'source'), '--prefix', 'team', '--json']);
  assert.equal(imported.status, 0, imported.stderr);
  assert.deepEqual(JSON.parse(imported.stdout).added, ['team/c']);
  assert.ok(cli(['list', '--names']).stdout.includes('team/c'));
  for (const shell of ['zsh', 'bash', 'fish']) assert.equal(cli(['completion', shell]).status, 0);
  assert.equal(cli(['completion', 'nope']).status, 1);
});

test('CLI folder registration, disambiguation, source switch, environment and disconnect', async () => {
  const tenant = join(root, 'client folder'); await mkdir(tenant);
  const path = join(tenant, 'config.yaml');
  await writeFile(path, 'apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster:\n    server: https://tenant.example.com\nusers: []\ncontexts:\n- name: tenant-dev\n  context:\n    cluster: c\ncurrent-context: ""\n');
  const standardBefore = await readFile(join(root, 'config'), 'utf8');
  const added = cli(['folder', 'add', 'Acme', tenant, '--json']);
  assert.equal(added.status, 0, added.stderr);
  const folder = JSON.parse(added.stdout);
  const listed = cli(['list', '--folder', 'Acme', '--json']);
  assert.equal(listed.status, 0, listed.stderr); assert.equal(JSON.parse(listed.stdout).contexts.length, 1);
  const used = cli(['use', 'tenant-dev', '--folder', folder.id]);
  assert.equal(used.status, 0, used.stderr);
  assert.equal(parse(await readFile(path, 'utf8'))['current-context'], 'tenant-dev');
  assert.equal(await readFile(join(root, 'config'), 'utf8'), standardBefore);
  assert.equal(JSON.parse(cli(['current', '--json']).stdout).path, path);
  assert.equal(JSON.parse(cli(['env', '--json']).stdout).path, path);
  assert.ok(cli(['env', '--shell', 'powershell']).stdout.startsWith('$env:KUBECONFIG'));
  assert.equal(cli(['folder', 'rename', 'Acme', '--name', 'Acme EU']).status, 0);
  assert.ok(JSON.parse(cli(['folder', 'list', '--json']).stdout).some((item: { name: string }) => item.name === 'Acme EU'));
  assert.equal(cli(['folder', 'remove', folder.id]).status, 0);
  assert.ok(await readFile(path, 'utf8'));
});

test('kcm shell resolves a tenant context without changing the original files or the global selection', { skip: process.platform === 'win32' }, async () => {
  const tenant = join(root, "client's isolated shell"); await mkdir(tenant);
  const path = join(tenant, 'config.yaml');
  await writeFile(path, 'apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster:\n    server: https://tenant.example.com\nusers: []\ncontexts:\n- name: tenant-dev\n  context:\n    cluster: c\n- name: other\n  context:\n    cluster: c\ncurrent-context: other\n');
  const added = cli(['folder', 'add', 'Cliente Shell', tenant, '--json']);
  assert.equal(added.status, 0, added.stderr);
  const sourceBefore = await readFile(path, 'utf8');
  const standardBefore = await readFile(join(root, 'config'), 'utf8');
  const settingsBefore = await readFile(join(root, 'settings.json'), 'utf8');
  const kcm = [process.execPath, '--import', 'tsx', resolve('src/cli.ts')].map(value => shellQuote(value)).join(' ');
  const commands = `printf 'KCM_FILE:%s\\n' "$KUBECONFIG"\n${kcm} current\n${kcm} namespace disposable\nexit 23\n`;
  const result = cli(['shell', 'tenant-dev', '--folder', 'Cliente Shell', '--file', path, '--shell', 'bash'], commands);
  assert.equal(result.status, 23, result.stderr);
  assert.ok(result.stdout.includes('[KCM: Cliente Shell / tenant-dev]'));
  assert.ok(result.stdout.split('\n').includes('tenant-dev'));
  assert.ok(result.stdout.includes('disposable'));
  const sessionPath = result.stdout.split('\n').find(line => line.startsWith('KCM_FILE:'))?.slice('KCM_FILE:'.length);
  assert.ok(sessionPath && sessionPath !== path);
  await assert.rejects(access(sessionPath));
  assert.equal(await readFile(path, 'utf8'), sourceBefore);
  assert.equal(await readFile(join(root, 'config'), 'utf8'), standardBefore);
  assert.equal(await readFile(join(root, 'settings.json'), 'utf8'), settingsBefore);
});
