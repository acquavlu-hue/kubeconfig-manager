import { useState } from 'react';
import { Play, X } from 'lucide-react';
import { Modal } from './Modal';
import { quickArguments, RESOURCE_TYPES } from '../shared/action-arguments';
import type { WorkspaceContext } from '../shared/types';
import type { SessionRequest } from '../shared/operations';

export function SessionLauncher({ context, kind, onClose, onLaunch }: {
  context: WorkspaceContext; kind: SessionRequest['kind']; onClose(): void; onLaunch(request: SessionRequest): void;
}) {
  const [request, setRequest] = useState<SessionRequest>({ contextId: context.id, kind, namespace: context.namespace || 'default',
    action: 'resources', resource: 'pods', tail: 200, fullAccess: false });
  const set = <K extends keyof SessionRequest>(key: K, value: SessionRequest[K]) => setRequest(current => ({ ...current, [key]: value }));
  const title = kind === 'shell' ? 'Terminale isolato' : kind === 'k9s' ? 'Apri k9s' : 'Comandi rapidi';
  let preview = ''; let error = '';
  if (kind === 'command') {
    try { preview = `kubectl ${quickArguments(request).join(' ')}`; } catch (cause) { error = String(cause).replace(/^Error: /, ''); }
  }
  return <Modal titleId="session-launch-title" busy={false} onClose={onClose}>
    <div className="modal-heading"><h2 id="session-launch-title">{title}</h2><button className="icon-button" aria-label="Chiudi" onClick={onClose}><X size={18} /></button></div>
    <p className="session-target"><strong>{context.folderName} / {context.name}</strong><br />{context.cluster}</p>
    <form onSubmit={event => { event.preventDefault(); if (!error) onLaunch(request); }}>
      <label className="field-label">Namespace della sessione<input required maxLength={63} pattern="[a-z0-9]([a-z0-9-]*[a-z0-9])?" value={request.namespace} onChange={event => set('namespace', event.target.value)} /></label>
      {kind === 'k9s' && <label className="session-checkbox"><input type="checkbox" checked={request.fullAccess} onChange={event => set('fullAccess', event.target.checked)} />Modalità completa (consente modifiche secondo i permessi Kubernetes)</label>}
      {kind === 'command' && <>
        <div className="form-grid"><label className="field-label">Azione<select value={request.action} onChange={event => {
          const action = event.target.value as SessionRequest['action']; setRequest(current => ({ ...current, action, resource: 'pods' }));
        }}><option value="resources">Elenca risorse</option><option value="describe">Describe</option><option value="events">Eventi</option><option value="logs">Log</option><option value="top">Top</option></select></label>
          {['resources', 'describe', 'top'].includes(request.action!) && <label className="field-label">Risorsa<select value={request.resource} onChange={event => set('resource', event.target.value)}>
            {(request.action === 'top' ? ['pods', 'nodes'] : RESOURCE_TYPES).map(resource => <option key={resource}>{resource}</option>)}
          </select></label>}</div>
        {['describe', 'logs'].includes(request.action!) && <label className="field-label">{request.action === 'logs' ? 'Nome pod' : 'Nome risorsa'}<input required maxLength={253} value={request.name || ''} onChange={event => set('name', event.target.value)} /></label>}
        {request.action === 'logs' && <><div className="form-grid"><label className="field-label">Container (facoltativo)<input value={request.container || ''} maxLength={253} onChange={event => set('container', event.target.value)} /></label><label className="field-label">Righe iniziali<input type="number" min={1} max={10000} value={request.tail} onChange={event => set('tail', Number(event.target.value))} /></label></div><label className="session-checkbox"><input type="checkbox" checked={request.follow || false} onChange={event => set('follow', event.target.checked)} />Segui i nuovi log</label></>}
        {preview && <code className="session-preview">{preview}</code>}
        {error && <p role="status">{error}</p>}
      </>}
      <p className="settings-note">Il kubeconfig originale e la selezione locale restano invariati. La nuova scheda mantiene la propria sessione anche quando selezioni un altro contesto.</p>
      {kind === 'k9s' && <p>{request.fullAccess ? 'k9s completo: sono disponibili le operazioni consentite dal tuo utente.' : 'k9s si aprirà in sola lettura.'}</p>}
      <div className="modal-footer"><button type="button" className="button secondary" onClick={onClose}>Annulla</button><button className="button primary" disabled={!!error}><Play size={15} />{kind === 'k9s' ? request.fullAccess ? 'Apri k9s completo' : 'Apri k9s in sola lettura' : kind === 'command' ? 'Esegui nella nuova scheda' : 'Apri terminale'}</button></div>
    </form>
  </Modal>;
}
