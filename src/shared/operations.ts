export type ToolName = 'kubectl' | 'k9s';
export interface InstalledTool { version: string; path: string }
export interface ToolStatus { name: ToolName; selected: string; installed: InstalledTool[] }
export type QuickAction = 'resources' | 'describe' | 'events' | 'logs' | 'top';
export interface SessionRequest {
  contextId: string;
  kind: 'shell' | 'k9s' | 'command' | 'agent';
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
export const AGENT_DURATIONS = [15, 30, 60] as const;
export interface AgentProfile {
  id: string;
  contextId: string;
  namespace: string;
  expiresAt: string;
  configPath: string;
}
export interface SessionInfo {
  id: string;
  label: string;
  namespace: string;
  kind: SessionRequest['kind'];
  readOnly: boolean;
  command: string;
}
export const TERMINAL_WINDOW_PREFIX = 'terminal-';
export interface TerminalBatch {
  cursor: number;
  data: number[];
  truncated: boolean;
  interrupted: boolean;
  detached: boolean;
  exitCode: number | null;
}
