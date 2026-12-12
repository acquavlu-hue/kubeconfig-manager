import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Maximize, Minimize, X } from 'lucide-react';
import { TerminalPane } from './TerminalPane';
import type { SessionRequest } from '../shared/operations';

export interface TerminalTab { key: string; label: string; request: SessionRequest }

const MIN_HEIGHT = 210;
function clampHeight(height: number) {
  return Math.max(MIN_HEIGHT, Math.min(height, window.innerHeight - 130));
}

export function TerminalDock({ tabs, onClose }: { tabs: TerminalTab[]; onClose(key: string): void }) {
  const latest = tabs.at(-1)?.key;
  const [selected, setSelected] = useState(latest);
  const [collapsed, setCollapsed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [height, setHeight] = useState(() => clampHeight(400));
  const [focusRequest, setFocusRequest] = useState(0);
  const drag = useRef<{ y: number; height: number } | null>(null);
  const previousLatest = useRef(latest);
  const focusTerminal = () => setFocusRequest(request => request + 1);

  useEffect(() => {
    if (previousLatest.current !== latest && tabs.some(tab => tab.key === previousLatest.current)) {
      setSelected(latest);
      setCollapsed(false);
    }
    previousLatest.current = latest;
  }, [latest, tabs]);

  const active = tabs.some(tab => tab.key === selected) ? selected : latest;
  return <section className={`terminal-dock ${collapsed ? 'collapsed' : ''} ${expanded ? 'expanded' : ''}`}
    aria-label="Sessioni isolate" style={{ height: collapsed || expanded ? undefined : height }}>
    {!collapsed && !expanded && <div className="terminal-grip" role="separator" aria-label="Ridimensiona il terminale"
      aria-orientation="horizontal" aria-valuemin={MIN_HEIGHT} aria-valuemax={window.innerHeight - 130}
      aria-valuenow={height} tabIndex={0}
      onPointerDown={event => {
        if (event.button !== 0) return;
        drag.current = { y: event.clientY, height: event.currentTarget.parentElement!.getBoundingClientRect().height };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => { if (drag.current) setHeight(clampHeight(drag.current.height + drag.current.y - event.clientY)); }}
      onPointerUp={focusTerminal}
      onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={event => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        setHeight(current => clampHeight(current + (event.key === 'ArrowUp' ? 32 : -32)));
      }} />}
    <div className="terminal-header">
      <div className="terminal-tabs" role="tablist" aria-label="Schede terminale">
        {tabs.map(tab => <div key={tab.key} className={`terminal-tab ${active === tab.key ? 'active' : ''}`}>
          <button role="tab" id={`tab-${tab.key}`} aria-controls={`pane-${tab.key}`} aria-selected={active === tab.key}
            onClick={() => { setSelected(tab.key); setCollapsed(false); focusTerminal(); }}>
            {tab.request.kind === 'agent' ? 'Agente · ' : tab.request.kind === 'k9s' ? 'k9s · ' : tab.request.kind === 'command' ? `${tab.request.action} · ` : ''}{tab.label}
          </button>
          <button className="icon-button" aria-label={`Chiudi sessione ${tab.label}`} title="Termina e chiudi la sessione"
            onClick={() => onClose(tab.key)}><X size={13} /></button>
        </div>)}
      </div>
      <div className="terminal-controls">
        <button className="icon-button" aria-label={expanded ? 'Ripristina dimensione' : 'Massimizza terminale'}
          title={expanded ? 'Ripristina dimensione' : 'Massimizza terminale'}
          onClick={() => { setExpanded(!expanded); setCollapsed(false); focusTerminal(); }}>
          {expanded ? <Minimize size={16} /> : <Maximize size={16} />}
        </button>
        <button className="icon-button" aria-label={collapsed ? 'Espandi terminale' : 'Riduci terminale'}
          aria-expanded={!collapsed} onClick={() => { setExpanded(false); setCollapsed(!collapsed); }}>
          {collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        </button>
      </div>
    </div>
    {tabs.map(tab => <TerminalPane key={tab.key} paneId={`pane-${tab.key}`} labelledBy={`tab-${tab.key}`}
      label={tab.label} visible={!collapsed && active === tab.key} focusRequest={focusRequest} source={tab.request} />)}
  </section>;
}

export function DetachedTerminal({ id }: { id: string }) {
  return <main className="terminal-dock terminal-window" aria-label="Terminale staccato">
    <TerminalPane label="Terminale" source={id} visible />
  </main>;
}
