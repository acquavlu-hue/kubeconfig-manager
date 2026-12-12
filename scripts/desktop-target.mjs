import { spawnSync } from 'node:child_process';

function rustTool(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.status === 0) return result.stdout;

  if (result.error?.code === 'ENOENT') {
    console.error(`Build desktop: ${command} non trovato nel PATH. Installa Rust stabile da https://rustup.rs/ e riapri il terminale.`);
    if (process.platform !== 'win32') {
      console.error('Se hai appena installato Rust con rustup, esegui . "$HOME/.cargo/env" nella shell corrente.');
    }
  } else {
    console.error(`Build desktop: ${command} non è utilizzabile.`);
    const detail = result.stderr?.trim() || result.error?.message;
    if (detail) console.error(detail);
  }
  process.exit(1);
}

export const target = /^host: (.+)$/m.exec(rustTool('rustc', ['-vV']))?.[1].trim();
export const arch = { aarch64: 'arm64', x86_64: 'x64' }[target?.split('-')[0]];
export const platform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform];
if (!target || !arch || !platform) throw new Error(`Piattaforma desktop non supportata: ${target}.`);
rustTool('cargo', ['--version']);
