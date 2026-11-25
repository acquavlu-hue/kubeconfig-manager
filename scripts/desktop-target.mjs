import { execFileSync } from 'node:child_process';

export const target = /^host: (.+)$/m.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))?.[1].trim();
export const arch = { aarch64: 'arm64', x86_64: 'x64' }[target?.split('-')[0]];
export const platform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform];
if (!target || !arch || !platform) throw new Error(`Piattaforma desktop non supportata: ${target}.`);
