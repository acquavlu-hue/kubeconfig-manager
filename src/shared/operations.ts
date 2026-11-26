export type ToolName = 'kubectl' | 'k9s';
export interface InstalledTool { version: string; path: string }
export interface ToolStatus { name: ToolName; selected: string; installed: InstalledTool[] }
export type QuickAction = 'resources' | 'describe' | 'events' | 'logs' | 'top';
export interface SessionRequest {
  contextId: string;
  kind: 'shell' | 'k9s' | 'command';
  namespace?: string;
  fullAccess?: boolean;
  shell?: string;
  action?: QuickAction;
  resource?: string;
  name?: string;
  container?: string;
  follow?: boolean;
  tail?: number;
}
export interface SessionInfo {
  id: string;
  label: string;
  namespace: string;
  kind: SessionRequest['kind'];
  readOnly: boolean;
  command: string;
}
export type TerminalEvent = { event: 'data'; sequence: number; data: number[] }
  | { event: 'exit'; code: number } | { event: 'error'; message: string };
