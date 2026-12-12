import { KubeconfigManager } from '../core/kubeconfig';
import { configPath, expandPath, readSettings, saveConfigPath, updateSettings } from '../core/settings';
import { ContextWorkspace } from '../core/workspace';
import { openIsolatedTerminal, prepareDesktopSession } from '../core/isolated-shell';
import { MAX_FILE_BYTES } from '../core/files';
import { prepareOperation } from '../core/operations';
import { createAgent, listAgents, prepareAgentOperation, revokeAgent } from '../core/agents';
import { installTool, listTools, latestToolVersion, selectTool, toolName } from '../core/tools';
import type { SessionRequest } from '../shared/operations';
import type { AddContextInput, ThemePreference } from '../shared/types';

const manager = async () => new KubeconfigManager(await configPath());
const workspace = new ContextWorkspace();
function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}
function string(value: unknown, max = 1000): string {
  if (typeof value !== 'string' || value.length > max) throw new Error('Parametro non valido.');
  return value;
}
type Handler = (...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
function handle(operation: string, handler: Handler) {
  handlers.set(operation, handler);
}
function registerHandlers() {
  handle('agent-list', async id => listAgents(await workspace.find({ id: string(id, 10000) })));
  handle('agent-create', async (id, namespace, minutes) => {
    const context = await workspace.find({ id: string(id, 10000) });
    if (typeof minutes !== 'number') throw new Error('Durata non valida.');
    return createAgent(context, string(namespace, 63), minutes);
  });
  handle('agent-revoke', async (contextId, id) => {
    const context = await workspace.find({ id: string(contextId, 10000) });
    await revokeAgent(context, string(id, 50));
    return null;
  });
  handle('tools-list', listTools);
  handle('tools-latest', async name => latestToolVersion(toolName(name)));
  handle('tools-install', async (name, version) => installTool(toolName(name), string(version, 40)));
  handle('tools-select', async (name, version) => selectTool(toolName(name), string(version, 40)));
  handle('prepare-session', async input => {
    if (!input || typeof input !== 'object') throw new Error('Sessione non valida.');
    const request = input as SessionRequest;
    if (request.kind === 'agent') {
      const { cleanup: _cleanup, ...session } = await prepareAgentOperation(string(request.contextId, 50));
      return session;
    }
    const context = await workspace.find({ id: string(request.contextId, 10000) });
    const { cleanup: _cleanup, ...session } = await prepareOperation(context, request);
    return session;
  });
  handle('get-theme', async () => {
    const { theme } = await readSettings();
    return isThemePreference(theme) ? theme : 'system';
  });
  handle('set-theme', async (theme: unknown) => {
    if (!isThemePreference(theme)) throw new Error('Tema non valido.');
    await updateSettings(settings => { settings.theme = theme; });
    return theme;
  });
  handle('snapshot', async () => workspace.snapshot());
  handle('open-shell', async id => {
    const context = await workspace.find({ id: string(id, 10000) });
    const session = await prepareDesktopSession(context);
    await openIsolatedTerminal(session);
    return { label: session.label, shell: session.shell };
  });
  handle('use', async id => workspace.use({ id: string(id, 10000) }));
  handle('favorite', async id => workspace.favorite(string(id, 10000)));
  handle('namespace', async (id, namespace) => workspace.namespace({ id: string(id, 10000) }, string(namespace, 63)));
  handle('import-file', async (path, prefix) => (await manager()).importFile(string(path, 10000), string(prefix, 80)));
  handle('import-text', async (text, prefix) => (await manager()).importText(string(text, MAX_FILE_BYTES), string(prefix, 80)));
  handle('add', async input => {
    if (!input || typeof input !== 'object') throw new Error('Contesto non valido.');
    const fields = input as Record<string, unknown>;
    const safe: AddContextInput = { name: string(fields.name, 200), server: string(fields.server, 2048) };
    for (const field of ['namespace', 'token', 'certificateAuthority'] as const) if (fields[field] !== undefined) safe[field] = string(fields[field], field === 'namespace' ? 63 : 1024 * 1024);
    return (await manager()).add(safe);
  });
  handle('choose-config', async path => {
    const candidate = new KubeconfigManager(expandPath(string(path, 10000)));
    const override = process.env.KCM_KUBECONFIG;
    if (override && expandPath(override) !== candidate.path) throw new Error('KCM_KUBECONFIG fissa il file Standard. Rimuovi la variabile e riapri l’app per scegliere un altro file.');
    if (!(await candidate.snapshot()).exists) throw new Error('Il file selezionato non è più disponibile.');
    await saveConfigPath(candidate.path);
    return workspace.snapshot();
  });
  handle('reveal', async () => {
    const state = await (await manager()).snapshot();
    if (!state.exists) throw new Error('Il file verrà creato al primo import.');
    return state.path;
  });
  handle('add-folder', async (name, path, recursive) => {
    if (typeof recursive !== 'boolean') throw new Error('Opzione sottocartelle non valida.');
    await workspace.addFolder(string(name, 80), string(path, 10000), recursive); return workspace.snapshot();
  });
  handle('rename-folder', async (id, name) => { await workspace.renameFolder(string(id), string(name, 80)); return workspace.snapshot(); });
  handle('remove-folder', async id => { await workspace.removeFolder(string(id)); return workspace.snapshot(); });
  handle('reveal-folder', async id => {
    const folder = (await readSettings()).folders?.find(item => item.id === string(id));
    if (!folder) throw new Error('Cartella non trovata.');
    return folder.path;
  });
}

registerHandlers();

async function main() {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const { operation, args } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const handler = handlers.get(operation);
    if (!handler || !Array.isArray(args)) throw new Error('Operazione sconosciuta.');
    process.stdout.write(JSON.stringify({ data: await handler(...args) }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : 'Operazione non riuscita.' }));
  }
}

void main();
