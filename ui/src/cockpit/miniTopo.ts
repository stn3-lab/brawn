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
  selectVisibleSettledGems,
  shortNodeTitle,
  sortSettledNodes,
  STAR_SETTLED_COLLAPSED_ROWS,
  STAR_SETTLED_VISIBLE_DEFAULT,
  starModelBadge,
  statusLabel,
  type MiniTopoOptions,
  type StarModelBadge,
  type VisibleSettledOptions,
  type VisibleSettledResult,
} from "./starmap/markup";
export {
  pendingCapsuleMarkup,
  PendingCountdownTicker,
} from "./starmap/capsule";
export { MiniTopology } from "./starmap/controller";
