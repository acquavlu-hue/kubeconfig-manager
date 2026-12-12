import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { ArrowDownToLine, Copy, ExternalLink, Square } from 'lucide-react';
import { desktop } from './desktop';
import { terminalAPI } from './operations-api';
import type { SessionInfo, SessionRequest } from '../shared/operations';
import '@xterm/xterm/css/xterm.css';
import './terminal.css';

const INPUT_LIMIT = 1024 * 1024;
const INPUT_CHUNK = 8192;

export function TerminalPane({ source, label, visible, paneId, labelledBy, focusRequest }: {
  source: SessionRequest | string;
  label: string;
  visible: boolean;
  paneId?: string;
  labelledBy?: string;
  focusRequest?: number;
}) {
  const detachedWindow = typeof source === 'string';
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const syncSize = useRef<() => void>(() => {});
  const isVisible = useRef(visible);
  const [info, setInfo] = useState<SessionInfo | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [detached, setDetached] = useState(false);
  const [moving, setMoving] = useState(false);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const container = host.current!;
    const term = new Terminal({ cursorBlink: true, fontSize: 12, fontFamily: '"SFMono-Regular", Consolas, monospace',
      scrollback: 5000, disableStdin: true, allowProposedApi: false });
    const fit = new FitAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(searchAddon);
    term.open(container);
    terminal.current = term;
    search.current = searchAddon;

    let disposed = false;
    let id = '';
    let cursor = 0;
    let elsewhere = false;
    let hasExited = false;
    let queuedInput = 0;
    let pendingInput = Promise.resolve();
    let nextRead: ReturnType<typeof setTimeout>;
    let lastSize = '';
    let pendingResize = Promise.resolve();

    const theme = () => {
      const dark = document.documentElement.dataset.theme === 'dark';
      term.options.theme = dark ? { background: '#101a1d', foreground: '#dbe7e4', cursor: '#6dcdb1', selectionBackground: '#2c5b51' }
        : { background: '#f8fbfa', foreground: '#243c35', cursor: '#167d72', selectionBackground: '#bfe7dc' };
    };
    theme();
    const themeObserver = new MutationObserver(theme);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    const isOwner = () => detachedWindow || !elsewhere;
    const resize = () => {
      if (!isVisible.current || !isOwner() || !container.clientWidth || !container.clientHeight) return;
      fit.fit();
      const { cols, rows } = term;
      const size = `${cols}x${rows}`;
      if (!id || hasExited || lastSize === size) return;
      lastSize = size;
      pendingResize = pendingResize.then(async () => {
        if (!disposed && !hasExited && isOwner() && size === lastSize) await terminalAPI.resize(id, cols, rows);
      }).catch(() => { if (lastSize === size) lastSize = ''; });
    };
    syncSize.current = resize;
    const sizeObserver = new ResizeObserver(resize);
    sizeObserver.observe(container);

    const encoder = new TextEncoder();
    function queueInput(data: Uint8Array) {
      if (!id || !isOwner() || hasExited) return;
      if (queuedInput + data.length > INPUT_LIMIT) {
        setError('Input in coda troppo grande. Riprova dopo che il terminale ha risposto.');
        return;
      }
      queuedInput += data.length;
      for (let offset = 0; offset < data.length; offset += INPUT_CHUNK) {
        const bytes = Array.from(data.subarray(offset, offset + INPUT_CHUNK));
        pendingInput = pendingInput.then(async () => {
          if (!disposed && !hasExited && isOwner()) await terminalAPI.write(id, bytes);
        }).catch(cause => {
          if (!disposed && !hasExited && isOwner()) setError(String(cause));
        }).finally(() => { queuedInput -= bytes.length; });
      }
    }
    const input = term.onData(data => queueInput(encoder.encode(data)));
    const binary = term.onBinary(data => queueInput(Uint8Array.from(data, char => char.charCodeAt(0))));

    async function read() {
      try {
        const batch = await terminalAPI.read(id, cursor, elsewhere);
        if (disposed) return;
        const changedView = batch.detached !== elsewhere;
        elsewhere = batch.detached;
        if (changedView) {
          setDetached(elsewhere);
          lastSize = '';
        }
        // The PTY is ready before the first VT bytes are parsed. Terminal replies
        // generated during startup (for example cursor reports) can go back immediately.
        term.options.disableStdin = !isOwner() || hasExited;
        if (batch.truncated) term.reset();
        if (batch.data.length) await new Promise<void>(resolve => term.write(new Uint8Array(batch.data), resolve));
        if (disposed) return;
        cursor = batch.cursor;
        if (changedView && isOwner()) {
          resize();
          if (isVisible.current) term.focus();
        }
        if (batch.exitCode !== null) {
          if (batch.interrupted) setError('L’output finale è stato interrotto.');
          hasExited = true;
          setExitCode(batch.exitCode);
          term.options.disableStdin = true;
          // The dock still tracks detach/reattach for completed tabs.
          if (detachedWindow) return;
        }
        nextRead = setTimeout(() => { void read(); }, hasExited ? 450 : 0);
      } catch (cause) {
        if (!disposed) setError(String(cause));
      }
    }

    // React's development mount probe is cleaned up before this starts a PTY.
    const start = setTimeout(async () => {
      try {
        resize();
        const session = typeof source === 'string' ? await terminalAPI.info(source) : await terminalAPI.start(source, term.cols, term.rows);
        id = session.id;
        if (disposed) {
          if (!detachedWindow) await terminalAPI.release(id);
          return;
        }
        setInfo(session);
        if (!detachedWindow) resize();
        // Read after obtaining the session ID so input and protocol replies can be sent.
        void read();
        if (isVisible.current) term.focus();
      } catch (cause) {
        if (!disposed) setError(String(cause));
      }
    }, 0);

    return () => {
      disposed = true;
      clearTimeout(start);
      clearTimeout(nextRead);
      sizeObserver.disconnect();
      themeObserver.disconnect();
      input.dispose();
      binary.dispose();
      if (id && !detachedWindow) void terminalAPI.release(id).catch(() => {});
      terminal.current = null;
      term.dispose();
    };
  }, [source, detachedWindow]);

  useEffect(() => {
    isVisible.current = visible;
    if (!visible || (!detachedWindow && detached)) return;
    const frame = requestAnimationFrame(() => { syncSize.current(); terminal.current?.focus(); });
    return () => cancelAnimationFrame(frame);
  }, [visible, detachedWindow, detached, focusRequest]);

  const move = async () => {
    if (!info) return;
    setMoving(true);
    try {
      if (detachedWindow) await terminalAPI.reattach(info.id);
      else await terminalAPI.detach(info.id);
    } catch (cause) { setError(String(cause)); }
    finally { setMoving(false); }
  };
  const kind = info?.kind ?? (typeof source !== 'string' ? source.kind : undefined);
  const namespace = info?.namespace ?? (typeof source !== 'string' ? source.namespace : undefined);
  const mode = kind === 'shell' ? 'Shell isolata' : info?.readOnly === false ? 'Modalità completa' : 'Sola lettura';
  const status = exitCode !== null ? `Terminata · codice ${exitCode}` : info ? 'Attiva' : error ? 'Avvio non riuscito' : 'Avvio…';
  const isAway = detached && !detachedWindow;
  const moveLabel = detachedWindow ? 'Riaggancia al pannello' : isAway ? 'Mostra finestra terminale' : 'Stacca in una finestra';

  return <div className="terminal-pane" id={paneId} role={paneId ? 'tabpanel' : undefined} aria-labelledby={labelledBy} hidden={!visible}>
    <div className="terminal-session-bar">
      <span><strong>{info?.label || label}</strong>{namespace && ` · namespace iniziale ${namespace}`}</span>
      <span className="terminal-mode">{mode} · {status}</span>
      <button className="icon-button" title={moveLabel} aria-label={moveLabel} disabled={!info || moving} onClick={() => void move()}>
        {detachedWindow ? <ArrowDownToLine size={16} /> : <ExternalLink size={16} />}
      </button>
      <button className="icon-button" title="Copia selezione" aria-label="Copia selezione" disabled={isAway} onClick={() => {
        const text = terminal.current?.getSelection();
        if (text) void desktop.copyText(text);
      }}><Copy size={14} /></button>
      <button className="icon-button" disabled={isAway || exitCode !== null || !info} title="Termina sessione" aria-label="Termina sessione"
        onClick={() => { if (info) void terminalAPI.stop(info.id).catch(cause => setError(String(cause))); }}><Square size={14} /></button>
    </div>
    {kind !== 'k9s' && !isAway && <div className="terminal-search">
      <input aria-label="Cerca nell’output del terminale" placeholder="Cerca nell’output…" value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); search.current?.findNext(query); } }} />
      <button onClick={() => search.current?.findPrevious(query)}>Precedente</button>
      <button onClick={() => search.current?.findNext(query)}>Successivo</button>
    </div>}
    {kind === 'command' && info?.command && !isAway && <code className="terminal-command">{info.command}</code>}
    {error && <div className="terminal-error" role="alert">{error}</div>}
    {isAway && <div className="terminal-away"><button className="button secondary" onClick={() => void move()}>
      <ExternalLink size={16} />Mostra finestra terminale</button></div>}
    <div ref={host} className="terminal-host" hidden={isAway} />
  </div>;
}
