// Wire contracts for the local Brawn Daemon.

export type DaemonMode = "sidecar" | "standalone";

export interface DaemonMetadata {
  pid: number;
  port: number;
  token: string;
  mode: DaemonMode;
  version: string;
  started_at: string;
  host_adapter: string;
  build_id?: string;
}

export type DaemonEventType =
  | "snapshot"
  | "task"
  | "pending"
  | "brain"
  | "settings"
  | "heartbeat";

export interface DaemonEvent {
  id: number;
  type: DaemonEventType;
  timestamp: string;
  conversation_id?: string;
  project_root?: string;
  data: unknown;
}

export type DaemonEventInput = Omit<DaemonEvent, "id" | "timestamp"> & {
  timestamp?: string;
};
