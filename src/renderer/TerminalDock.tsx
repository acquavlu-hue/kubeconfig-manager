import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { ChevronDown, ChevronUp, Copy, Square, X } from 'lucide-react';
import { desktop } from './desktop';
import { terminalAPI } from './operations-api';
import type { SessionInfo, SessionRequest } from '../shared/operations';
import '@xterm/xterm/css/xterm.css';
import './terminal.css';

export interface TerminalTab { key: string; label: string; request: SessionRequest }
export function TerminalDock({ tabs, onClose }: { tabs: TerminalTab[]; onClose(key: string): void }) {
  const [selected, setSelected] = useState(tabs.at(-1)?.key || '');
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => { setSelected(tabs.at(-1)?.key || ''); setCollapsed(false); }, [tabs.length]);
  const active = tabs.some(tab => tab.key === selected) ? selected : tabs.at(-1)?.key;
  return <section className={`terminal-dock ${collapsed ? 'collapsed' : ''}`} aria-label="Sessioni isolate">
    <div className="terminal-tabs" role="tablist" aria-label="Schede terminale">{tabs.map(tab => <div key={tab.key} className={`terminal-tab ${active === tab.key ? 'active' : ''}`}>
      <button role="tab" id={`tab-${tab.key}`} aria-controls={`pane-${tab.key}`} aria-selected={active === tab.key} onClick={() => { setSelected(tab.key); setCollapsed(false); }}>{tab.request.kind === 'k9s' ? 'k9s · ' : tab.request.kind === 'command' ? `${tab.request.action} · ` : ''}{tab.label}</button>
      <button className="icon-button" aria-label={`Chiudi sessione ${tab.label}`} title="Termina e chiudi la sessione" onClick={() => onClose(tab.key)}><X size={13} /></button>
    </div>)}<button className="icon-button terminal-collapse" aria-label={collapsed ? 'Espandi terminale' : 'Riduci terminale'} aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}>{collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}</button></div>
    {tabs.map(tab => <TerminalPane key={tab.key} tab={tab} visible={!collapsed && active === tab.key} />)}
  </section>;
}

function TerminalPane({ tab, visible }: { tab: TerminalTab; visible: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const sessionId = useRef('');
  const [info, setInfo] = useState<SessionInfo | null>(null);
  const [status, setStatus] = useState('Avvio…');
  const [finished, setFinished] = useState(false);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let disposed = false;
    let id = '';
    let lastAck = 0;
    let exited = false;
    let writes = Promise.resolve();
    const term = new Terminal({ cursorBlink: true, fontSize: 12, fontFamily: '"SFMono-Regular", Consolas, monospace',
      scrollback: 5000, allowProposedApi: false, allowTransparency: false, convertEol: false });
    const fitAddon = new FitAddon(); const searchAddon = new SearchAddon();
    term.loadAddon(fitAddon); term.loadAddon(searchAddon);
    term.open(host.current!);
    terminal.current = term; fit.current = fitAddon; search.current = searchAddon;
    const theme = () => {
      const dark = document.documentElement.dataset.theme === 'dark';
      term.options.theme = dark ? { background: '#101a1d', foreground: '#dbe7e4', cursor: '#6dcdb1', selectionBackground: '#2c5b51' }
        : { background: '#f8fbfa', foreground: '#243c35', cursor: '#167d72', selectionBackground: '#bfe7dc' };
    };
    theme();
    const themeObserver = new MutationObserver(theme); themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const resize = () => {
      if (host.current?.getClientRects().length) {
        fitAddon.fit();
        if (id) void terminalAPI.resize(id, term.cols, term.rows).catch(() => {});
      }
    };
    const observer = new ResizeObserver(resize); observer.observe(host.current!);
    const acknowledge = (sequence: number) => {
      lastAck = Math.max(lastAck, sequence);
      if (id) void terminalAPI.ack(id, lastAck).catch(() => {});
    };
    const input = term.onData(data => {
      if (!id) return;
      if (data.length > 1024 * 1024) { setError('Incolla al massimo 1 MB per volta.'); return; }
      // Keep each IPC message bounded, including large clipboard pastes.
      const characters = Array.from(data);
      for (let index = 0; index < characters.length; index += 8192) {
        const chunk = characters.slice(index, index + 8192).join('');
        writes = writes.then(() => disposed || exited ? undefined : terminalAPI.write(id, chunk))
          .catch(cause => { if (!disposed) setError(String(cause)); });
      }
    });
    // Schedule after mount so React StrictMode's probe never creates a process.
    const start = setTimeout(() => {
      resize();
      void terminalAPI.start(tab.request, event => {
        if (disposed) return;
        if (event.event === 'data') term.write(new Uint8Array(event.data), () => acknowledge(event.sequence));
        else if (event.event === 'exit') { exited = true; setStatus(`Terminata · codice ${event.code}`); setFinished(true); term.options.disableStdin = true; }
        else { setError(event.message); }
      }, term.cols, term.rows).then(session => {
        id = session.id;
        if (disposed) { void terminalAPI.stop(id); return; }
        sessionId.current = id; setInfo(session); if (!exited) setStatus('Attiva');
        if (lastAck) acknowledge(lastAck);
        resize(); term.focus();
      }).catch(cause => { if (!disposed) { setError(String(cause)); setStatus('Avvio non riuscito'); setFinished(true); } });
    }, 0);
    return () => {
      disposed = true; clearTimeout(start); observer.disconnect(); themeObserver.disconnect(); input.dispose();
      if (id) void terminalAPI.stop(id).catch(() => {});
      terminal.current = null; term.dispose();
    };
  }, [tab]);
  useEffect(() => { if (visible) { fit.current?.fit(); terminal.current?.focus(); } }, [visible]);
  return <div className="terminal-pane" id={`pane-${tab.key}`} role="tabpanel" aria-labelledby={`tab-${tab.key}`} hidden={!visible}>
    <div className="terminal-session-bar"><span><strong>{info?.label || tab.label}</strong> · namespace iniziale {info?.namespace || tab.request.namespace}</span>
      <span className="terminal-mode">{tab.request.kind === 'shell' ? 'Shell isolata' : info?.readOnly !== false ? 'Sola lettura' : 'Modalità completa'} · {status}</span>
      <button className="icon-button" title="Copia selezione" aria-label="Copia selezione" onClick={() => { const text = terminal.current?.getSelection(); if (text) void desktop.copyText(text); }}><Copy size={14} /></button>
      <button className="icon-button" disabled={finished || !info} title="Termina sessione" aria-label="Termina sessione" onClick={() => void terminalAPI.stop(sessionId.current).catch(cause => setError(String(cause)))}><Square size={14} /></button>
    </div>
    <div className="terminal-search"><input aria-label="Cerca nell’output del terminale" placeholder="Cerca nell’output…" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); search.current?.findNext(query); } }} /><button onClick={() => search.current?.findPrevious(query)}>Precedente</button><button onClick={() => search.current?.findNext(query)}>Successivo</button></div>
    {info?.command && <code className="terminal-command">{info.command}</code>}
    {error && <div className="terminal-error" role="alert">{error}</div>}
    <div ref={host} className="terminal-host" />
  </div>;
}
