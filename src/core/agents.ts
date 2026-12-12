import { execFile } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { optionalRead, withFileLock } from './files';
import { findExecutable, prepareIsolatedSession } from './isolated-shell';
import { KubeconfigManager } from './kubeconfig';
import { readSettings, settingsPath } from './settings';
import { resolveTool } from './tools';
import { agentRules, applicableClusterRoles, record, verifyAgentRules, verifyDiscoveryRole } from './agent-policy';
import { namespaceValue } from '../shared/action-arguments';
import { AGENT_DURATIONS } from '../shared/operations';
import type { AgentProfile } from '../shared/operations';
import type { WorkspaceContext } from '../shared/types';

type StoredProfile = Omit<AgentProfile, 'configPath'> & { clusterFingerprint: string; configHash: string };
const profileId = /^kcm-agent-[a-f0-9]{32}$/;
const validId = (id: string) => id.length === 42 && profileId.test(id);
const root = () => join(dirname(settingsPath()), 'agents');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function profileDirectory(id: string) {
  if (!validId(id)) throw new Error('ID dell’identità agente non valido.');
  return join(root(), id);
}

async function getProfile(id: string): Promise<StoredProfile> {
  const raw = await optionalRead(join(profileDirectory(id), 'profile.json'));
  if (!raw) throw new Error('Identità agente non trovata.');
  const profile = JSON.parse(raw) as StoredProfile;
  if (profile.id !== id || !namespaceValue(profile.namespace) || typeof profile.contextId !== 'string' ||
    !Number.isFinite(Date.parse(profile.expiresAt)) || !/^[a-f0-9]{64}$/.test(profile.clusterFingerprint) || !/^[a-f0-9]{64}$/.test(profile.configHash)) {
    throw new Error('Metadati dell’identità agente non validi.');
  }
  return profile;
}

function publicProfile(profile: StoredProfile): AgentProfile {
  return { id: profile.id, contextId: profile.contextId, namespace: profile.namespace, expiresAt: profile.expiresAt,
    configPath: join(profileDirectory(profile.id), 'kubeconfig.yaml') };
}

function sameSource(profile: StoredProfile, context: WorkspaceContext): boolean {
  if (profile.contextId === context.id) return true;
  try {
    // Relinking a collection changes its ID while the source file and context stay the same.
    const source: unknown = JSON.parse(profile.contextId);
    return Array.isArray(source) && source[1] === resolve(context.filePath) && source[2] === context.name;
  } catch { return false; }
}

export async function listAgents(context?: WorkspaceContext): Promise<AgentProfile[]> {
  const entries = await readdir(root(), { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const stored = await Promise.all(entries.filter(entry => entry.isDirectory() && validId(entry.name))
    .map(entry => getProfile(entry.name).catch(() => undefined)));
  return stored.filter((profile): profile is StoredProfile => !!profile && (!context || sameSource(profile, context)))
    .sort((a, b) => b.expiresAt.localeCompare(a.expiresAt)).map(publicProfile);
}

async function kubectlPath(): Promise<string> {
  if ((await readSettings()).tools?.kubectl) return resolveTool('kubectl');
  const executable = await findExecutable(process.platform === 'win32' ? ['kubectl.exe'] : ['kubectl'], ['/opt/homebrew/bin', '/usr/local/bin']);
  if (!executable) throw new Error('Installa kubectl in Preferenze → Strumenti o aggiungilo al PATH.');
  return resolve(executable);
}

function parseResponse(output: string): unknown {
  try { return JSON.parse(output); }
  catch { throw new Error('Kubernetes non ha restituito una risposta JSON valida.'); }
}

function kubectl(executable: string, file: string, context: string, namespace: string, args: string[], input?: string, agent = false): Promise<string> {
  return new Promise((accept, reject) => {
    const child = execFile(executable, ['--kubeconfig', file, `--context=${context}`, `--namespace=${namespace}`, '--request-timeout=12s', ...args], {
      env: agent ? { ...process.env, KUBERC: 'off' } : process.env, timeout: 20_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (!error) { accept(stdout); return; }
      // Output from kubectl or a credential plugin can contain credentials.
      if (/\bForbidden\b/i.test(stderr)) reject(new Error('Kubernetes ha negato l’operazione. Verifica le autorizzazioni del contesto selezionato.'));
      else if (/\bUnauthorized\b/i.test(stderr)) reject(new Error('Il cluster ha rifiutato l’autenticazione.'));
      else reject(new Error('Richiesta a Kubernetes fallita. Verifica connettività, autenticazione e versione di kubectl.'));
    });
    child.stdin?.on('error', () => { /* The process exit reports errors. */ });
    child.stdin?.end(input);
  });
}

async function adminSnapshot(context: WorkspaceContext) {
  const config = await new KubeconfigManager(context.filePath).isolatedConfig(context.name);
  const parsed = parse(config);
  const source = record(parsed.clusters[0]?.cluster);
  if (typeof source.server !== 'string') throw new Error('Endpoint Kubernetes non valido.');
  const url = new URL(source.server);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || source['insecure-skip-tls-verify']) {
    throw new Error('Le identità agente richiedono un endpoint HTTPS con verifica TLS attiva e senza credenziali nell’URL.');
  }
  if (source['proxy-url']) throw new Error('La creazione di identità agente non supporta proxy configurati nel kubeconfig.');
  const cluster: Record<string, string> = { server: source.server };
  if (typeof source['tls-server-name'] === 'string' && source['tls-server-name']) cluster['tls-server-name'] = source['tls-server-name'];
  const inline = source['certificate-authority-data'];
  const caPath = source['certificate-authority'];
  if (inline || caPath) {
    const ca = typeof inline === 'string' && inline ? Buffer.from(inline, 'base64').toString('utf8')
      : typeof caPath === 'string' ? await optionalRead(caPath) : undefined;
    if (!ca || !/^(?:\s*-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----)+\s*$/.test(ca)) {
      throw new Error('Il certificato CA del contesto non è valido.');
    }
    try { for (const pem of ca.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)!) new X509Certificate(pem); }
    catch { throw new Error('Il certificato CA del contesto non è valido.'); }
    cluster['certificate-authority-data'] = Buffer.from(ca).toString('base64');
  }
  return { config, cluster, fingerprint: hash(JSON.stringify(cluster)) };
}

async function withAdmin<T>(context: WorkspaceContext, namespace: string, operation: (
  run: (args: string[], input?: string) => Promise<string>, executable: string, source: Awaited<ReturnType<typeof adminSnapshot>>, work: string,
) => Promise<T>): Promise<T> {
  const source = await adminSnapshot(context);
  const executable = await kubectlPath();
  const work = await mkdtemp(join(tmpdir(), 'kcm-agent-admin-'));
  try {
    const file = join(work, 'admin.yaml');
    await writeFile(file, source.config, { mode: 0o600, flag: 'wx' });
    const connection = [`--server=${source.cluster.server}`, '--insecure-skip-tls-verify=false', `--cache-dir=${join(work, 'discovery')}`];
    return await operation((args, input) => kubectl(executable, file, context.name, namespace, [...args, ...connection], input), executable, source, work);
  } finally { await rm(work, { recursive: true, force: true }); }
}

export async function createAgent(context: WorkspaceContext, requestedNamespace: string, minutes: number): Promise<AgentProfile> {
  const namespace = namespaceValue(requestedNamespace);
  if (!namespace || namespace !== namespace.trim()) throw new Error('Specifica un namespace valido per l’identità agente.');
  if (!(AGENT_DURATIONS as readonly number[]).includes(minutes)) throw new Error('Durata richiesta non valida. Usa 15, 30 o 60 minuti.');
  const id = `kcm-agent-${randomUUID().replace(/-/g, '')}`;
  return withAdmin(context, namespace, async (run, executable, source, work) => {
    const json = async (args: string[]) => parseResponse(await run([...args, '-o', 'json']));
    const checkBindings = async () => {
      const bindings = await json(['get', 'rolebindings.rbac.authorization.k8s.io', '--all-namespaces']);
      const clusterBindings = await json(['get', 'clusterrolebindings.rbac.authorization.k8s.io']);
      for (const role of applicableClusterRoles(clusterBindings, bindings, id, namespace)) {
        verifyDiscoveryRole(await json(['get', 'clusterroles.rbac.authorization.k8s.io', role]));
      }
    };
    const metadata = { name: id, namespace, labels: { 'app.kubernetes.io/managed-by': 'kubecontext' } };
    const objects = [
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata, automountServiceAccountToken: false },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata, rules: agentRules },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata,
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: id }, subjects: [{ kind: 'ServiceAccount', name: id, namespace }] },
    ];
    const resources = ['serviceaccount', 'role.rbac.authorization.k8s.io', 'rolebinding.rbac.authorization.k8s.io'];
    const created: string[] = [];
    let attempted = false;
    let localDirectory: string | undefined;
    try {
      // Check inherited bindings before creating anything. Kubernetes RBAC grants are additive.
      await checkBindings();
      for (const [index, object] of objects.entries()) {
        attempted = true;
        await run(['create', '--filename=-', '--validate=false', '--output=name'], JSON.stringify(object));
        created.push(`${resources[index]}/${id}`);
      }
      await checkBindings();
      const started = Date.now();
      const status = record(record(await json(['create', 'token', id, `--duration=${minutes}m`])).status);
      if (typeof status.token !== 'string' || !status.token || typeof status.expirationTimestamp !== 'string') {
        throw new Error('Kubernetes non ha restituito un token con scadenza.');
      }
      const expires = Date.parse(status.expirationTimestamp);
      if (!(expires > Date.now() && expires <= started + minutes * 60_000 + 60_000)) throw new Error('La durata restituita dal cluster supera il limite richiesto oppure il token è scaduto.');
      const config = stringify({ apiVersion: 'v1', kind: 'Config', 'current-context': id,
        clusters: [{ name: 'cluster', cluster: source.cluster }], users: [{ name: id, user: { token: status.token } }],
        contexts: [{ name: id, context: { cluster: 'cluster', user: id, namespace } }],
      });
      const agentFile = join(work, 'agent.yaml');
      await writeFile(agentFile, config, { mode: 0o600, flag: 'wx' });
      const review = await kubectl(executable, agentFile, id, namespace,
        ['create', '--filename=-', '--validate=false', '--output=json', `--cache-dir=${join(work, 'agent-discovery')}`], JSON.stringify({
        apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectRulesReview', spec: { namespace },
      }), true);
      verifyAgentRules(parseResponse(review));
      const profile: StoredProfile = { id, contextId: context.id, namespace, expiresAt: new Date(expires).toISOString(),
        clusterFingerprint: source.fingerprint, configHash: hash(config) };
      await mkdir(root(), { recursive: true, mode: 0o700 });
      const directory = profileDirectory(id);
      await mkdir(directory, { mode: 0o700 });
      localDirectory = directory;
      await writeFile(join(directory, 'kubeconfig.yaml'), config, { mode: 0o600, flag: 'wx' });
      await writeFile(join(directory, 'profile.json'), JSON.stringify(profile), { mode: 0o600, flag: 'wx' });
      return publicProfile(profile);
    } catch (error) {
      if (localDirectory) await rm(localDirectory, { recursive: true, force: true }).catch(() => {});
      const cleanup = await Promise.allSettled(created.reverse().map(resource => run(deleteArgs([resource], false))));
      const message = error instanceof Error ? error.message : 'Creazione non riuscita.';
      const mayRemain = attempted && (created.length < objects.length || cleanup.some(result => result.status === 'rejected'));
      throw new Error(mayRemain ? `${message} Verifica eventuali risorse residue con nome ${id} nel namespace ${namespace}.` : message);
    }
  });
}

function deleteArgs(resources: string[], wait: boolean) {
  return ['delete', ...resources, '--ignore-not-found=true', `--wait=${wait}`, '--timeout=8s', '--dry-run=none'];
}

export async function revokeAgent(context: WorkspaceContext, id: string): Promise<void> {
  await getProfile(id);
  await withFileLock(join(profileDirectory(id), 'profile.json'), async () => {
    const profile = await getProfile(id);
    if (!sameSource(profile, context)) throw new Error('Seleziona il file e il contesto amministrativo che hanno creato l’identità.');
    await withAdmin(context, profile.namespace, async (run, _executable, source) => {
      if (source.fingerprint !== profile.clusterFingerprint) throw new Error('Seleziona un contesto amministrativo del cluster originale.');
      await run(deleteArgs([`rolebinding.rbac.authorization.k8s.io/${id}`], true));
      await run(deleteArgs([`serviceaccount/${id}`, `role.rbac.authorization.k8s.io/${id}`], true));
    });
    await rm(join(profileDirectory(id), 'kubeconfig.yaml'), { force: true });
    await rm(join(profileDirectory(id), 'profile.json'), { force: true });
  });
  // The lock was stored inside the profile directory.
  await rmdir(profileDirectory(id));
}

export async function prepareAgentOperation(id: string, shell?: string) {
  const profile = await getProfile(id);
  if (Date.parse(profile.expiresAt) <= Date.now()) throw new Error('Il token dell’identità agente è scaduto. Crea una nuova identità.');
  const { configPath } = publicProfile(profile);
  const config = await optionalRead(configPath);
  if (!config || hash(config) !== profile.configHash) throw new Error('Il kubeconfig agente è mancante o è stato modificato.');
  const executable = await kubectlPath();
  const namespace = profile.namespace;
  const context: WorkspaceContext = { id, name: id, cluster: 'cluster', user: id, server: '', namespace,
    filePath: configPath, relativePath: 'kubeconfig.yaml', folderId: 'agents', folderName: 'Agente sola lettura' };
  const session = await prepareIsolatedSession(context, shell, homedir(), { config });
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const paths = process.platform === 'win32' ? [join(systemRoot, 'System32'), systemRoot] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  session.env.PATH = [dirname(executable), ...paths].join(delimiter);
  session.env.KUBERC = 'off';
  return { ...session, cwd: session.directory, namespace, kind: 'agent', readOnly: true, command: 'Shell agente in sola lettura' };
}
