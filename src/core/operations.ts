import { dirname, delimiter, join } from 'node:path';
import { homedir } from 'node:os';
import { writeFile } from 'node:fs/promises';
import { KubeconfigManager } from './kubeconfig';
import { prepareIsolatedSession } from './isolated-shell';
import { readSettings } from './settings';
import { resolveTool, toolsDirectory } from './tools';
import { shellQuote } from '../shared/shell-quote';
import type { SessionRequest } from '../shared/operations';
import type { WorkspaceContext } from '../shared/types';

import { namespaceValue, quickArguments } from '../shared/action-arguments';
export { RESOURCE_TYPES, namespaceValue, quickArguments } from '../shared/action-arguments';

/** Prepared by the trusted backend. Only Rust/CLI see paths and environment. */
export async function prepareOperation(context: WorkspaceContext, request: SessionRequest, cwd = homedir()) {
  if (!['shell', 'k9s', 'command'].includes(request.kind)) throw new Error('Tipo di sessione non valido.');
  const namespace = namespaceValue(request.namespace ?? context.namespace) || 'default';
  const actionArgs = request.kind === 'command' ? quickArguments(request) : [];
  const settings = await readSettings();
  const tool = request.kind === 'shell' ? undefined : await resolveTool(request.kind === 'k9s' ? 'k9s' : 'kubectl');
  const paths: string[] = [];
  for (const name of ['kubectl', 'k9s'] as const) {
    if (settings.tools?.[name]) paths.push(dirname(await resolveTool(name)));
  }
  const session = await prepareIsolatedSession(context, request.shell, cwd);
  try {
    if (namespace !== context.namespace) await new KubeconfigManager(session.configPath).namespace(context.name, namespace);
    await writeFile(join(session.directory, 'settings.json'), JSON.stringify({ kubeconfig: session.configPath, tools: settings.tools }), { mode: 0o600 });
    session.env.KCM_TOOLS_DIR = toolsDirectory();
    session.env.PATH = [...new Set([...paths, ...(session.env.PATH || '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])].filter(Boolean).join(delimiter);
    // Windows environment names are case-insensitive, but a plain JS object is not.
    for (const key of Object.keys(session.env)) if (key.toLowerCase() === 'path' && key !== 'PATH') delete session.env[key];
    session.env.TERM = 'xterm-256color';
    session.env.COLORTERM = 'truecolor';
    delete session.env.NODE_OPTIONS; delete session.env.NODE_PATH;
    const readOnly = request.kind === 'command' || (request.kind === 'k9s' && request.fullAccess !== true);
    const args = request.kind === 'shell' ? session.args : request.kind === 'k9s'
      ? ['--kubeconfig', session.configPath, '--context', context.name, '--namespace', namespace, ...(readOnly ? ['--readonly'] : [])]
      : ['--kubeconfig', session.configPath, '--context', context.name, '--namespace', namespace, ...actionArgs];
    // K9s plugins/configuration are session-local; never share mutable state across tenants.
    if (request.kind === 'k9s') {
      session.env.K9S_CONFIG_DIR = join(session.directory, 'k9s');
      session.env.K9S_LOGS_DIR = join(session.directory, 'k9s-logs');
    }
    const executable = tool || session.executable;
    const previewArgs = request.kind === 'command' ? actionArgs : request.kind === 'k9s' ? ['--context', context.name, '--namespace', namespace, ...(readOnly ? ['--readonly'] : [])] : [];
    const command = request.kind === 'shell' ? 'Shell isolata' : [request.kind === 'k9s' ? 'k9s' : 'kubectl', ...previewArgs].map(value => shellQuote(value)).join(' ');
    return { ...session, executable, args, cwd, namespace, kind: request.kind, readOnly, command };
  } catch (error) { await session.cleanup(); throw error; }
}
