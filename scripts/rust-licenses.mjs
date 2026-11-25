import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const known = new Set([
  'MIT', 'MIT-0', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'BSL-1.0',
  'CC0-1.0', 'ISC', 'Unlicense', 'Zlib', 'Unicode-3.0', 'MPL-2.0', 'LLVM-exception',
]);

export async function writeRustLicenses(target) {
  const metadata = JSON.parse(execFileSync('cargo', [
    'metadata', '--locked', '--format-version', '1', '--manifest-path', 'src-tauri/Cargo.toml', '--filter-platform', target,
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
  const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
  const ids = new Set();
  function visit(id) {
    if (ids.has(id)) return;
    ids.add(id);
    for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some(kind => kind.kind === null)) visit(dep.pkg);
  }
  visit(metadata.resolve.root);
  const packages = metadata.packages.filter(pkg => pkg.source && ids.has(pkg.id));
  const byName = new Map(packages.map(pkg => [pkg.name, pkg]));
  const output = 'dist/licenses';
  const notices = [`KubeContext — Rust dependencies (${target})`];
  if (target.endsWith('-windows-msvc')) {
    notices.push('The Windows executable also links the Microsoft WebView2 Loader. See the WebView2 SDK distribution terms at https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution.');
  }
  const inventory = [];

  for (const pkg of packages) {
    const tokens = pkg.license?.split(/[\s()/]+/).filter(token => token && !['OR', 'AND', 'WITH'].includes(token));
    if (!tokens?.length || tokens.some(token => !known.has(token))) throw new Error(`Licenza Rust da verificare: ${pkg.name} ${pkg.version} (${pkg.license}).`);
    const dir = dirname(pkg.manifest_path);
    const files = (await readdir(dir, { withFileTypes: true }))
      .filter(file => file.isFile() && /^(?:licen[cs]es?|copying|notice|copyright)(?:[._-]|$)/i.test(file.name))
      .map(file => join(dir, file.name)).sort();
    if (pkg.license_file) files.push(join(dir, pkg.license_file));
    if (!files.length) {
      if (pkg.repository === 'https://github.com/madsmtm/objc2') files.push('licenses/rust/objc2.md');
      if (pkg.repository === 'https://github.com/wravery/webview2-rs') files.push('licenses/rust/webview2-rs.txt');
      if (pkg.repository === 'https://github.com/OpenByteDev/dlopen2') files.push('licenses/rust/dlopen2.txt');
      if (pkg.name === 'clipboard-win') files.push('licenses/rust/BSL-1.0.txt');
      if (pkg.name === 'selectors') files.push('licenses/rust/MPL-2.0.txt');
      if (pkg.name === 'alloc-stdlib') files.push(join(dirname(byName.get('alloc-no-stdlib').manifest_path), 'LICENSE'));
      if (pkg.name === 'libappindicator-sys') {
        const sibling = dirname(byName.get('libappindicator').manifest_path);
        files.push(...(await readdir(sibling)).filter(name => /^LICENSE/i.test(name)).map(name => join(sibling, name)));
      }
    }
    if (!files.length) throw new Error(`Testo di licenza Rust assente: ${pkg.name} ${pkg.version}.`);
    const source = `https://crates.io/crates/${pkg.name}/${pkg.version}`;
    notices.push(`${pkg.name} ${pkg.version} (${pkg.license})\n${source}`);
    for (const file of new Set(files)) notices.push(`--- ${basename(file)} ---\n${(await readFile(file, 'utf8')).trimEnd()}`);
    inventory.push({ name: pkg.name, version: pkg.version, license: pkg.license, source });
    if (tokens.includes('MPL-2.0')) {
      const archive = `${pkg.name}-${pkg.version}.crate`;
      const cache = join(dir, '../../..', 'cache', basename(dirname(dir)), archive);
      await mkdir(join(output, 'sources'), { recursive: true });
      await copyFile(cache, join(output, 'sources', archive));
    }
  }

  await writeFile(join(output, 'RUST-NOTICES.txt'), `${notices.join('\n\n')}\n`);
  await writeFile(join(output, 'RUST-DEPENDENCIES.json'), `${JSON.stringify(inventory, null, 2)}\n`);
  console.log(`Licenze Rust per ${target}: ${inventory.length} voci.`);
}
