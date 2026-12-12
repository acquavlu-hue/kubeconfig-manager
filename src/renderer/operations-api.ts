import { invoke } from '@tauri-apps/api/core';
import { request } from './desktop';
import type { AgentProfile, SessionInfo, SessionRequest, TerminalBatch, ToolName, ToolStatus } from '../shared/operations';

export const agentsAPI = {
  list: (context: string) => request<AgentProfile[]>('agent-list', context),
  create: (context: string, namespace: string, minutes: number) => request<AgentProfile>('agent-create', context, namespace, minutes),
  revoke: (context: string, id: string) => request<null>('agent-revoke', context, id),
};

export const toolsAPI = {
  list: () => request<ToolStatus[]>('tools-list'),
  latest: (name: ToolName) => request<string>('tools-latest', name),
  install: (name: ToolName, version: string) => request<ToolStatus[]>('tools-install', name, version),
  select: (name: ToolName, version: string) => request<ToolStatus[]>('tools-select', name, version),
};
export const terminalAPI = {
  start: (request: SessionRequest, cols: number, rows: number) => invoke<SessionInfo>('terminal_start', { request, cols, rows }),
  read: (id: string, cursor: number, knownDetached: boolean) => invoke<TerminalBatch>('terminal_read', { id, cursor, knownDetached }),
  info: (id: string) => invoke<SessionInfo>('terminal_info', { id }),
  detach: (id: string) => invoke<void>('terminal_detach', { id }),
  reattach: (id: string) => invoke<void>('terminal_reattach', { id }),
  write: (id: string, data: number[]) => invoke<void>('terminal_write', { id, data }),
  resize: (id: string, cols: number, rows: number) => invoke<void>('terminal_resize', { id, cols, rows }),
  stop: (id: string) => invoke<void>('terminal_stop', { id }),
  release: (id: string) => invoke<void>('terminal_release', { id }),
};
