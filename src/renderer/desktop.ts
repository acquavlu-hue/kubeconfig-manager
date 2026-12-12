import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { DesktopAPI, Reply, ThemePreference } from '../shared/types';

export async function request<T>(operation: string, ...args: unknown[]): Promise<Reply<T>> {
  try {
    if (!isTauri()) throw new Error('Apri l’app desktop con npm run dev.');
    return await invoke('desktop_request', { operation, args });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function subscribe<T>(event: string, callback: (payload: T) => void): () => void {
  if (!isTauri()) return () => {};
  let closed = false;
  let unlisten: (() => void) | undefined;
  void listen<T>(event, ({ payload }) => callback(payload)).then(cleanup => {
    if (closed) cleanup();
    else unlisten = cleanup;
  }).catch(error => console.error(error));
  return () => { closed = true; unlisten?.(); };
}

export const desktop: DesktopAPI = {
  getTheme: () => request('get-theme'),
  setTheme: theme => request('set-theme', theme),
  snapshot: () => request('snapshot'),
  switchContext: id => request('use', id),
  favorite: id => request('favorite', id),
  importFile: prefix => request('import-file', prefix),
  importText: (text, prefix) => request('import-text', text, prefix),
  addContext: input => request('add', input),
  setNamespace: (context, namespace) => request('namespace', context, namespace),
  chooseConfig: () => request('choose-config'),
  revealConfig: () => request('reveal'),
  pickFolder: () => request('pick-folder'),
  addFolder: (name, path, recursive) => request('add-folder', name, path, recursive),
  renameFolder: (id, name) => request('rename-folder', id, name),
  removeFolder: id => request('remove-folder', id),
  revealFolder: id => request('reveal-folder', id),
  openShell: id => request('open-shell', id),
  copyText: text => request('copy-text', text),
  onChanged: callback => subscribe('kcm-changed', callback),
  onAddRequested: callback => subscribe('kcm-add-requested', callback),
  onError: callback => subscribe('kcm-error', callback),
};

const darkMode = window.matchMedia('(prefers-color-scheme: dark)');
let preference: ThemePreference = 'system';

export function applyTheme(theme: ThemePreference) {
  preference = theme;
  document.documentElement.dataset.theme = theme === 'system' ? (darkMode.matches ? 'dark' : 'light') : theme;
}

applyTheme(preference);
darkMode.addEventListener('change', () => applyTheme(preference));
void desktop.getTheme().then(result => { if ('data' in result) applyTheme(result.data); });
