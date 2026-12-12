import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { arch, platform, target } from './desktop-target.mjs';
import { writeRustLicenses } from './rust-licenses.mjs';

const version = '24.22.2';
const folder = `node-v${version}-${platform === 'mac' ? 'darwin' : platform}-${arch}`;
const archive = `${folder}.${platform === 'win' ? 'zip' : 'tar.gz'}`;
const base = `https://nodejs.org/dist/v${version}/`;
const cache = 'dist/node-runtime';
const binary = `src-tauri/binaries/kcm-node-${target}${platform === 'win' ? '.exe' : ''}`;
const upstreamBinary = platform === 'win' ? 'node.exe' : 'bin/node';

await mkdir(cache, { recursive: true });
await mkdir('src-tauri/binaries', { recursive: true });

async function download(name) {
  const path = join(cache, name);
  if (await access(path).then(() => true, () => false)) return path;
  const response = await fetch(base + name, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Download Node.js fallito per ${name}: HTTP ${response.status}.`);
  await writeFile(path, Buffer.from(await response.arrayBuffer()));
  return path;
}

const checksums = await readFile(await download('SHASUMS256.txt'), 'utf8');
const expected = checksums.split(/\r?\n/).map(line => line.trim().split(/\s+/)).find(([, name]) => name === archive)?.[0];
if (!expected || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Checksum assente per ${archive}.`);
const path = await download(archive);
const hash = createHash('sha256');
for await (const chunk of createReadStream(path)) hash.update(chunk);
if (hash.digest('hex') !== expected) {
  await rm(path);
  throw new Error(`Checksum non valido per ${archive}. Riprova il download.`);
}

const work = await mkdtemp(join(tmpdir(), 'kcm-node-'));
try {
  const tar = platform === 'win' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', path, '-C', work, `${folder}/${upstreamBinary}`, `${folder}/LICENSE`]);
  await copyFile(join(work, folder, upstreamBinary), binary);
  await chmod(binary, 0o755);
  await copyFile(join(work, folder, 'LICENSE'), 'dist/licenses/LICENSE.node.txt');
} finally {
  await rm(work, { recursive: true, force: true });
}

await writeRustLicenses(target);
