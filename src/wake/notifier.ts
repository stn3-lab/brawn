// Zero-token completion notifier for Brawn executor jobs.
//
// Thin re-export barrel preserving every public notifier symbol while
// delegating implementation to cohesive submodules under `src/wake/`.

export { readHub } from "../adapters/agy/ls_hub";
export { conversationTranscriptPath } from "../adapters/agy/conversation_store";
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
export {
  resolveAgentapiInvocation,
  scrubWakeDetail,
  sendWake,
  type ResolveAgentapiOptions,
  type SendResult,
} from "./agentapi";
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
  pendingNotifications,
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
