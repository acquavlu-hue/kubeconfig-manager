import { Channel, invoke } from '@tauri-apps/api/core';
import { request } from './desktop';
import type { SessionInfo, SessionRequest, TerminalEvent, ToolName, ToolStatus } from '../shared/operations';

export const toolsAPI = {
  list: () => request<ToolStatus[]>('tools-list'),
  latest: (name: ToolName) => request<string>('tools-latest', name),
  install: (name: ToolName, version: string) => request<ToolStatus[]>('tools-install', name, version),
  select: (name: ToolName, version: string) => request<ToolStatus[]>('tools-select', name, version),
};
export const terminalAPI = {
  start: (request: SessionRequest, callback: (event: TerminalEvent) => void, cols: number, rows: number) => {
    const events = new Channel<TerminalEvent>();
    events.onmessage = callback;
    return invoke<SessionInfo>('terminal_start', { request, events, cols, rows });
  },
  write: (id: string, data: string) => invoke<void>('terminal_write', { id, data }),
  resize: (id: string, cols: number, rows: number) => invoke<void>('terminal_resize', { id, cols, rows }),
  ack: (id: string, sequence: number) => invoke<void>('terminal_ack', { id, sequence }),
  stop: (id: string) => invoke<void>('terminal_stop', { id }),
};
