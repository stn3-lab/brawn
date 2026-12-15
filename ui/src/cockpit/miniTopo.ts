/**
 * Two-tier constellation Star Map barrel.
 *
 * Re-exports all Star Map helpers, pending-completion capsule utilities,
 * model-badge helpers, and the `MiniTopology` controller from `./starmap/*`.
 */

export {
  applyStarModelBadge,
  compactTokenText,
  COMPLETION_HALO_MS,
  formatElapsed,
  gemColor,
  HOVER_INTENT_MS,
  isLiveNode,
  shortNodeTitle,
  starModelBadge,
  statusLabel,
  TTL_WARNING_MAX_SEC,
  TTL_WARNING_RATIO,
  type MiniTopoOptions,
  type StarModelBadge,
} from "./starmap/markup";
export {
  pendingCapsuleMarkup,
  PendingCountdownTicker,
} from "./starmap/capsule";
export { MiniTopology } from "./starmap/controller";
