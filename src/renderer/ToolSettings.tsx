import { useEffect, useState } from 'react';
import { Download, LoaderCircle, RefreshCw, Wrench } from 'lucide-react';
import { toolsAPI } from './operations-api';
import type { Reply } from '../shared/types';
import type { ToolName, ToolStatus } from '../shared/operations';

async function unwrap<T>(response: Promise<Reply<T>>): Promise<T> {
  const result = await response;
  if ('error' in result) throw new Error(result.error);
  return result.data;
}
export function ToolSettings({ notify }: { notify(message: string, error?: boolean): void }) {
  const [tools, setTools] = useState<ToolStatus[]>([]);
  const [versions, setVersions] = useState<Record<ToolName, string>>({ kubectl: 'latest', k9s: 'latest' });
  const [busy, setBusy] = useState('');
  useEffect(() => { void unwrap(toolsAPI.list()).then(setTools).catch(error => notify(String(error), true)); }, [notify]);
  const perform = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    try { await work(); } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
    finally { setBusy(''); }
  };
  return <section className="settings-card tool-settings">
    <div className="section-heading"><Wrench size={21} /><div><h3>Strumenti gestiti</h3><p>Scarica kubectl e k9s dalle distribuzioni ufficiali. Installazioni private, versioni selezionabili.</p></div></div>
    {tools.map(tool => <div className="managed-tool" key={tool.name}>
      <div className="tool-summary"><strong>{tool.name}</strong><span>{tool.selected || 'Non installato / selezionato'}</span></div>
      <label className="field-label">Versione da usare<select value={tool.selected} disabled={!!busy || !tool.installed.length}
        onChange={event => { const version = event.target.value; void perform(tool.name, async () => { setTools(await unwrap(toolsAPI.select(tool.name, version))); }); }}>
        {!tool.selected && <option value="">Seleziona una versione</option>}
        {tool.installed.map(item => <option value={item.version} key={item.version}>{item.version}</option>)}
      </select></label>
      <div className="tool-download"><label className="field-label">Versione da scaricare<input aria-label={`Versione ${tool.name}`} value={versions[tool.name]} maxLength={40} disabled={!!busy}
        onChange={event => setVersions(current => ({ ...current, [tool.name]: event.target.value }))} placeholder="latest oppure vX.Y.Z" /></label>
        <button className="button secondary" disabled={!!busy} onClick={() => void perform(tool.name, async () => {
          const version = await unwrap(toolsAPI.latest(tool.name)); setVersions(current => ({ ...current, [tool.name]: version }));
          notify(`Ultima versione stabile ${tool.name}: ${version}`);
        })}><RefreshCw size={15} />Cerca ultima</button>
        <button className="button primary" disabled={!!busy || !versions[tool.name]} onClick={() => void perform(tool.name, async () => {
          setTools(await unwrap(toolsAPI.install(tool.name, versions[tool.name]))); notify(`${tool.name} installato e selezionato.`);
        })}>{busy === tool.name ? <LoaderCircle size={15} className="spin" /> : <Download size={15} />}{busy === tool.name ? 'Operazione in corso…' : 'Scarica e usa'}</button>
      </div>
      {tool.installed.find(item => item.version === tool.selected)?.path && <code className="tool-path">{tool.installed.find(item => item.version === tool.selected)!.path}</code>}
    </div>)}
    <p className="settings-note">Il checksum SHA-256 viene verificato prima dell’installazione. Gli aggiornamenti sono manuali e valgono per le nuove sessioni. Per kubectl scegli una versione compatibile con i tuoi cluster (differenza massima supportata: una minor). Le licenze sono nella cartella di ciascuna versione.</p>
  </section>;
}
