import React, { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import App from './App';
import './styles.css';
import './theme.css';
import { TERMINAL_WINDOW_PREFIX } from '../shared/operations';

const label = isTauri() ? getCurrentWindow().label : 'main';
const DetachedTerminal = lazy(() => import('./TerminalDock').then(module => ({ default: module.DetachedTerminal })));
const content = label.startsWith(TERMINAL_WINDOW_PREFIX)
  ? <Suspense fallback={<div role="status">Caricamento terminale…</div>}><DetachedTerminal id={label.slice(TERMINAL_WINDOW_PREFIX.length)} /></Suspense>
  : <App />;

createRoot(document.getElementById('root')!).render(<React.StrictMode>{content}</React.StrictMode>);
