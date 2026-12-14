import type { FlowJobLike } from "./flow";
import type {
  Granularity,
  HealthSummary,
  LoopHealth,
  Surface,
  Telemetry,
  VerificationInfo,
} from "./contract";
import type { OrbStage, OrbState, OrbVendor } from "./orbs";

export type Json = Record<string, unknown>;
export type BatchScope = "current" | "all";
export type StatusKind = "running" | "done" | "issues" | "other";
export type IdleState = "active" | "warn" | "stalled" | null;

export interface StepInfo {
  index: number;
  kind: string;
  label: string;
  status: string;
  detail: string;
  timestamp: number | null;
}

export interface ChangedFile {
  path: string;
  additions: number | null;
  deletions: number | null;
  status: string;
}

export interface WorktreeInfo {
  branch: string;
  root: string;
  repoRoot: string;
  status: string;
}

export interface JobLogs {
  stdout: string[];
  stderr: string[];
}

export interface Job extends FlowJobLike {
  taskTitle: string;
  batchId: string;
  projectRoot: string;
  projectName: string;
  executor: string;
  role: string;
  mode: string;
  stage: OrbStage;
  orbState: OrbState;
  vendor: OrbVendor;
  modelProvider: string;
  modelLabel: string;
  statusText: string;
  phase: string;
  activityLabel: string;
  stageProgress: number;
  lastActivityAt: number | null;
  idleSec: number;
  prompt: string;
  summary: string;
  effectiveCwd: string;
  originalCwd: string;
  assignmentReason: string;
  startedAt: number | null;
  finishedAt: number | null;
  currentStep: StepInfo | null;
  steps: StepInfo[];
  changedFiles: ChangedFile[];
  /** Raw `git diff --stat` body retained for exact +add/-del rendering. */
  diffStat: string;
  originConversationId: string | null;
  wakeDeferredAt: number | null;
  worktree: WorktreeInfo | null;
  worktreeStatus: string;
  timeoutSec: number | null;
  timeoutReason: string;
  idleState: IdleState;
  exitCode: number | null;
  sessionId: string;
  model: string;
  telemetry: Telemetry | null;
  loopHealth: LoopHealth;
  loopWarningReason: string;
  verification: VerificationInfo | null;
  logs: JobLogs;
  raw: Json;
}

export interface BatchInfo {
  id: string;
  title: string;
  projectRoot: string;
  running: number;
  completed: number;
  failed: number;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface ProjectInfo {
  projectRoot: string;
  projectName: string;
  running: number;
  total: number;
  updatedAt: number | null;
}

export interface ActiveProject {
  projectRoot: string | null;
  projectName: string | null;
}

export interface ExecutorCapabilities {
  dsh: boolean;
  claude: boolean;
  codex: boolean;
  agy?: boolean;
  agentapi: boolean;
}

export interface DashboardState {
  jobs: Job[];
  batches: BatchInfo[];
  projects: ProjectInfo[];
  activeProject: ActiveProject;
  capabilities: ExecutorCapabilities | null;
  focusBatchId: string;
  batchScope: BatchScope;
  healthSummary: HealthSummary | null;
  projectHealthSummary: HealthSummary | null;
  surface: Surface | null;
  granularity: Granularity;
  selectedJobDetail: Job | null;
  selectedJobId: string;
}
