import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { settingsPath, readSettings, updateSettings } from './settings';
import { withFileLock } from './files';
import type { ToolName, ToolStatus } from '../shared/operations';

const MAX_DOWNLOAD = 200 * 1024 * 1024;
const MAX_BINARY = 300 * 1024 * 1024;
export const TOOL_NAMES: ToolName[] = ['kubectl', 'k9s'];
export function toolName(value: unknown): ToolName {
  if (value !== 'kubectl' && value !== 'k9s') throw new Error('Strumenti supportati: kubectl, k9s.');
  return value;
}
export function toolVersion(value: string): string {
  if (!/^v?\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) throw new Error('Specifica una versione stabile, ad esempio v1.35.0.');
  return value.startsWith('v') ? value : `v${value}`;
}
export function toolsDirectory(): string {
  return resolve(process.env.KCM_TOOLS_DIR || join(dirname(settingsPath()), 'tools'));
}
export function toolAsset(name: ToolName, version: string, platform = process.platform, arch = process.arch) {
  version = toolVersion(version);
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['arm64', 'x64'].includes(arch)) throw new Error('Sistema o architettura non supportati.');
  const cpu = arch === 'x64' ? 'amd64' : 'arm64';
  const binary = `${name}${platform === 'win32' ? '.exe' : ''}`;
  const os = platform === 'win32' ? 'windows' : platform;
  if (name === 'kubectl') {
    const url = `https://dl.k8s.io/release/${version}/bin/${os}/${cpu}/${binary}`;
    return { binary, url, checksumUrl: `${url}.sha256`, archive: false, filename: binary,
      licenseUrl: `https://raw.githubusercontent.com/kubernetes/kubernetes/${version}/LICENSE` };
  }
  const title = os[0].toUpperCase() + os.slice(1);
  const filename = `k9s_${title}_${cpu}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;
  const base = `https://github.com/derailed/k9s/releases/download/${version}`;
  return { binary, url: `${base}/${filename}`, checksumUrl: `${base}/checksums.sha256`, archive: true, filename,
    licenseUrl: `https://raw.githubusercontent.com/derailed/k9s/${version}/LICENSE` };
}
export function expectedChecksum(text: string, filename?: string): string {
  if (!filename && /^[a-f\d]{64}$/i.test(text.trim())) return text.trim().toLowerCase();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([a-f\d]{64})\s+\*?(.+)$/i);
    if (match && match[2] === filename) return match[1].toLowerCase();
  }
  throw new Error('Checksum ufficiale non disponibile per questo file.');
}
async function response(url: string) {
  let result: Response;
  try { result = await fetch(url, { signal: AbortSignal.timeout(180000), headers: { 'User-Agent': 'KubeContext' } }); }
  catch { throw new Error('Download non disponibile. Controlla connessione, proxy e accesso alle distribuzioni ufficiali.'); }
  if (!result.ok || !result.body) throw new Error(`Download non riuscito (${result.status}). Riprova o scegli un’altra versione.`);
  return result;
}
async function download(url: string, destination: string, limit: number) {
  const result = await response(url);
  let bytes = 0;
  const bound = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    callback(bytes > limit ? new Error('Download oltre il limite consentito.') : null, chunk);
  } });
  await pipeline(Readable.fromWeb(result.body! as never), bound, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
}
async function smallText(url: string): Promise<string> {
  const result = await response(url);
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const data of Readable.fromWeb(result.body! as never)) {
    const chunk = Buffer.from(data); bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error('Metadati del download troppo grandi.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
export async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function extractBinary(archive: string, binary: string, destination: string) {
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  // Extract only the known member to stdout: never unpack archive paths onto disk.
  const child = spawn(tar, ['-xOf', archive, binary], { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
  child.stderr.resume();
  const exited = new Promise<void>((accept, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? accept() : reject(new Error('Impossibile estrarre il programma scaricato.')));
  });
  let bytes = 0;
  const bounded = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    callback(bytes > MAX_BINARY ? new Error('Binario oltre il limite consentito.') : null, chunk);
  } });
  try {
    await Promise.all([pipeline(child.stdout, bounded, createWriteStream(destination, { flags: 'wx', mode: 0o700 })), exited]);
    if (!bytes) throw new Error('Il programma scaricato è vuoto.');
  } finally { child.kill(); }
}
async function validateInstalled(directory: string, binary: string, name: ToolName, version: string) {
  const metadata = JSON.parse(await readFile(join(directory, 'installation.json'), 'utf8'));
  if (metadata.name !== name || metadata.version !== version || metadata.platform !== process.platform || metadata.arch !== process.arch) throw new Error('Installazione non valida per questo sistema.');
  const file = join(directory, binary);
  await access(file, constants.X_OK);
  if (await hashFile(file) !== metadata.binarySha256) throw new Error(`Installazione ${name} ${version} modificata. Sposta la cartella ${directory} e reinstalla la versione.`);
  return file;
}
export async function listTools(): Promise<ToolStatus[]> {
  const settings = await readSettings();
  return Promise.all(TOOL_NAMES.map(async name => {
    const base = join(toolsDirectory(), name);
    const versions = await readdir(base, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const installed = [];
    for (const entry of versions.filter(entry => entry.isDirectory() && /^v\d+\.\d+\.\d+$/.test(entry.name))) {
      const path = join(base, entry.name, `${name}${process.platform === 'win32' ? '.exe' : ''}`);
      try { await access(path, constants.X_OK); installed.push({ version: entry.name, path }); } catch { /* Incomplete install. */ }
    }
    installed.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
    return { name, installed, selected: settings.tools?.[name] || '' };
  }));
}
export async function latestToolVersion(name: ToolName): Promise<string> {
  if (name === 'kubectl') return toolVersion((await smallText('https://dl.k8s.io/release/stable.txt')).trim());
  const release = JSON.parse(await smallText('https://api.github.com/repos/derailed/k9s/releases/latest'));
  if (release.prerelease || release.draft) throw new Error('Nessuna release stabile disponibile.');
  return toolVersion(release.tag_name);
}
export async function installTool(name: ToolName, requested: string) {
  const version = requested === 'latest' ? await latestToolVersion(name) : toolVersion(requested);
  const asset = toolAsset(name, version);
  const base = join(toolsDirectory(), name);
  await mkdir(base, { recursive: true, mode: 0o700 });
  await withFileLock(join(base, 'install'), async () => {
    const destination = join(base, version);
    try { await access(destination); throw new Error('Versione già installata. Selezionala dall’elenco.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = await mkdtemp(join(base, '.download-'));
    try {
      const checksum = expectedChecksum(await smallText(asset.checksumUrl), asset.archive ? asset.filename : undefined);
      const file = join(temporary, 'download');
      await download(asset.url, file, MAX_DOWNLOAD);
      if (await hashFile(file) !== checksum) throw new Error('Checksum non valido: download scartato.');
      const binary = join(temporary, asset.binary);
      if (asset.archive) { await extractBinary(file, asset.binary, binary); await rm(file); }
      else await rename(file, binary);
      await chmod(binary, 0o700);
      // Keep the upstream license alongside every managed version.
      await writeFile(join(temporary, 'LICENSE.txt'), await smallText(asset.licenseUrl), { mode: 0o600 });
      await writeFile(join(temporary, 'installation.json'), JSON.stringify({ name, version, platform: process.platform, arch: process.arch,
        source: asset.url, sha256: checksum, binarySha256: await hashFile(binary), installedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
      await rename(temporary, destination);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  });
  await selectTool(name, version);
  return listTools();
}
export async function resolveTool(name: ToolName, requested?: string): Promise<string> {
  const version = requested || (await readSettings()).tools?.[name];
  if (!version) throw new Error(`${name} non installato/selezionato. Apri Preferenze → Strumenti o usa kcm tools install ${name}.`);
  const selected = toolVersion(version);
  return validateInstalled(join(toolsDirectory(), name, selected), `${name}${process.platform === 'win32' ? '.exe' : ''}`, name, selected);
}
export async function selectTool(name: ToolName, version: string) {
  version = toolVersion(version);
  await resolveTool(name, version);
  await updateSettings(settings => { settings.tools = { ...settings.tools, [name]: version }; });
  return listTools();
}
