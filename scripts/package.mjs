import { execFileSync } from 'node:child_process';
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { arch, platform, target } from './desktop-target.mjs';

const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const output = resolve('release');
const name = `KubeContext-${version}-${platform}-${arch}`;
const targetDir = resolve('src-tauri', process.env.CARGO_TARGET_DIR || 'target', target, 'release');
const extension = platform === 'win' ? '.exe' : '';
const cli = resolve('node_modules/@tauri-apps/cli/tauri.js');

execFileSync(process.execPath, [cli, 'build', '--target', target, ...(platform === 'mac' ? ['--bundles', 'app'] : ['--no-bundle']), '--', '--locked'], { stdio: 'inherit' });
await mkdir(output, { recursive: true });

if (platform === 'mac') {
  const app = join(targetDir, 'bundle/macos/KubeContext.app');
  execFileSync('ditto', ['-c', '-k', '--keepParent', app, join(output, `${name}.zip`)]);
  const work = await mkdtemp(join(tmpdir(), 'kcm-dmg-'));
  try {
    execFileSync('ditto', [app, join(work, 'KubeContext.app')]);
    await symlink('/Applications', join(work, 'Applications'));
    execFileSync('hdiutil', ['create', '-ov', '-format', 'UDZO', '-volname', 'KubeContext', '-srcfolder', work, join(output, `${name}.dmg`)], { stdio: 'inherit' });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
} else {
  const work = await mkdtemp(join(tmpdir(), 'kcm-package-'));
  const app = join(work, 'KubeContext');
  try {
    await mkdir(app);
    await copyFile(join(targetDir, `kubecontext${extension}`), join(app, platform === 'win' ? 'KubeContext.exe' : 'kubecontext'));
    await copyFile(join(targetDir, `kcm-node${extension}`), join(app, `kcm-node${extension}`));
    await copyFile('dist/backend.cjs', join(app, 'backend.cjs'));
    await cp('dist/licenses', join(app, 'licenses'), { recursive: true });
    if (platform === 'win') {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Compress-Archive -LiteralPath $env:KCM_ARCHIVE_SOURCE -DestinationPath $env:KCM_ARCHIVE_DESTINATION -Force'], {
        env: { ...process.env, KCM_ARCHIVE_SOURCE: app, KCM_ARCHIVE_DESTINATION: join(output, `${name}.zip`) },
      });
    } else {
      await chmod(join(app, 'kubecontext'), 0o755);
      await chmod(join(app, 'kcm-node'), 0o755);
      execFileSync('tar', ['-czf', join(output, `${name}.tar.gz`), '-C', work, 'KubeContext']);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
