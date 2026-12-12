import { useEffect, useState } from 'react';
import { Copy, KeyRound, Terminal, X } from 'lucide-react';
import { Modal } from './Modal';
import { desktop } from './desktop';
import { agentsAPI } from './operations-api';
import { AGENT_DURATIONS } from '../shared/operations';
import type { AgentProfile } from '../shared/operations';
import type { WorkspaceContext } from '../shared/types';

export function AgentLauncher({ context, onClose, onOpen }: {
  context: WorkspaceContext;
  onClose(): void;
  onOpen(profile: AgentProfile): void;
}) {
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [namespace, setNamespace] = useState(context.namespace || 'default');
  const [minutes, setMinutes] = useState(30);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [revoking, setRevoking] = useState('');

  useEffect(() => {
    let active = true;
    void agentsAPI.list(context.id).then(result => {
      if (!active) return;
      if ('error' in result) setError(result.error);
      else setProfiles(result.data);
      setLoading(false);
    });
    return () => { active = false; };
  }, [context.id]);

  async function create() {
    setError('');
    setBusy('Verifica dei permessi e creazione in corso…');
    try {
      const result = await agentsAPI.create(context.id, namespace.trim(), minutes);
      if ('error' in result) setError(result.error);
      else setProfiles(previous => [result.data, ...previous]);
    } finally { setBusy(''); }
  }
  async function revoke(id: string) {
    setError('');
    setBusy('Revoca in corso…');
    try {
      const result = await agentsAPI.revoke(context.id, id);
      if ('error' in result) setError(result.error);
      else setProfiles(previous => previous.filter(profile => profile.id !== id));
      setRevoking('');
    } finally { setBusy(''); }
  }

  return <Modal titleId="agent-launch-title" busy={!!busy} onClose={onClose}>
    <div className="modal-heading">
      <h2 id="agent-launch-title">Shell per agenti</h2>
      <button className="icon-button" aria-label="Chiudi" disabled={!!busy} onClick={onClose}><X size={18} /></button>
    </div>
    <p className="session-target"><strong>{context.folderName} / {context.name}</strong><br />{context.cluster}</p>
    <form onSubmit={event => { event.preventDefault(); void create(); }}>
      <div className="form-grid">
        <label className="field-label">Namespace<input required maxLength={63} value={namespace}
          disabled={!!busy} onChange={event => setNamespace(event.target.value)} /></label>
        <label className="field-label">Durata richiesta<select value={minutes} disabled={!!busy} onChange={event => setMinutes(Number(event.target.value))}>
          {AGENT_DURATIONS.map(value => <option value={value} key={value}>{value} minuti</option>)}
        </select></label>
      </div>
      <p className="settings-note">Crea un ServiceAccount e un Role nel namespace scelto. L’agente può consultare risorse e log del namespace con un token temporaneo. La shell usa i permessi del tuo utente sul computer.</p>
      <button className="button primary" disabled={loading || !!busy || !!revoking}><KeyRound size={15} />Crea kubeconfig in sola lettura</button>
    </form>
    {loading && <p role="status">Caricamento delle identità…</p>}
    {busy && <p role="status">{busy}</p>}
    {error && <p className="terminal-error" role="alert">{error}</p>}
    {profiles.length > 0 && <section className="agent-profiles" aria-label="Identità create">
      <h3>Identità create</h3>
      {profiles.map(profile => {
        const expired = Date.parse(profile.expiresAt) <= Date.now();
        return <article className="agent-profile" key={profile.id}>
          <strong>{profile.namespace}</strong> · {expired ? 'Scaduta' : `Scade ${new Date(profile.expiresAt).toLocaleString('it-IT')}`}
          <code title={profile.configPath}>{profile.id}</code>
          {revoking === profile.id ? <div className="button-row">
            <button type="button" className="button secondary" disabled={!!busy} onClick={() => setRevoking('')}>Annulla</button>
            <button type="button" className="button primary" disabled={!!busy} onClick={() => void revoke(profile.id)}>Conferma revoca</button>
          </div> : <div className="button-row">
            <button type="button" className="button secondary" disabled={!!busy || expired} onClick={() => onOpen(profile)}><Terminal size={15} />Apri shell</button>
            <button type="button" className="button quiet" disabled={!!busy || expired} onClick={async () => {
              const result = await desktop.copyText(profile.configPath);
              if ('error' in result) setError(result.error);
              else setCopied(profile.id);
            }}><Copy size={15} />{copied === profile.id ? 'Percorso copiato' : 'Copia percorso'}</button>
            <button type="button" className="button quiet" disabled={!!busy} onClick={() => setRevoking(profile.id)}>Revoca</button>
          </div>}
        </article>;
      })}
    </section>}
  </Modal>;
}
