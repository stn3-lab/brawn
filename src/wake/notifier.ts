// Zero-token completion notifier for Brawn executor jobs.
//
// Thin re-export barrel preserving public host-agnostic notifier symbols while
// delegating implementation to cohesive submodules under `src/wake/`.

export {
  TERMINAL_STATUSES,
  RUNNING_STATUSES,
  resolveStateDir,
  logTail,
  readJobSnapshot,
  isAbnormalTerminalJob,
  readSummary,
  type JobSnapshot,
} from "./snapshot";
export type { WakeSendResult as SendResult } from "../adapters/types";
export {
  reconcileOrphanedJob,
  terminateJobProcess,
  superviseRunningJob,
  type TerminationHooks,
} from "./reconcile";
export {
  WAKE_VERIFY_TIMEOUT_MS,
  WAKE_VERIFY_POLL_MS,
  WAKE_RETRY_BASE_SEC,
  WAKE_RETRY_MAX_SEC,
  MAX_WAKE_ATTEMPTS,
  DEFAULT_WAKE_IDLE_DEBOUNCE_SEC,
  DEFAULT_BATCH_SETTLE_MAX_SEC,
  createWakeToken,
  recordWakeDelivery,
  wakeRetryDelaySec,
  markNotified,
  markWakeDeferred,
  markWakeIdleDebounce,
  type WakeDeliveryAudit,
} from "./delivery_state";
export {
  buildNotification,
  lastWakeAt,
  transcriptIdle,
  conversationIdle,
} from "./notification_builder";
export {
  verifyWakeDelivery,
  runNotifierTick,
  runAutoReturnTick,
  reportPendingCompletions,
  startNotifier,
  type WakeTargetResolver,
  type NotifierOptions,
  type WakeVerificationResult,
  type NotifierTickResult,
  type AutoReturnTickResult,
  type NotifierHandle,
} from "./tick";
