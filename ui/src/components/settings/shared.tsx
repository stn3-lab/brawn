/** @jsxImportSource preact */
/**
 * Shared Preact primitives, metadata keys, and pure formatting helpers for the
 * Settings slide-over components.
 */

import { Fragment, type ComponentChildren, type VNode } from "preact";

export const SETTINGS_GROUP_KEYS = [
  "orchestration",
  "automation",
  "context",
  "interface",
] as const;

export type SettingsGroupKey = (typeof SETTINGS_GROUP_KEYS)[number];

export const SETTINGS_SECTION_KEYS = [
  "activation",
  "agents",
  "guards",
  "panel",
  "interjected",
  "sidebar",
  "context",
  "ttl",
  "language",
  "developer",
  "update",
  "environment",
] as const;

export const INTERJECTED_GRACE_PRESETS = [5, 15, 30, 60] as const;

export interface EnvironmentCardState {
  copyState?: "idle" | "copied" | "failed";
  cleanupBusy?: boolean;
  cleanupMessage?: string;
  updateCheckBusy?: boolean;
  upgradeBusy?: boolean;
  upgradedVersion?: string;
}

export function formatBytes(value: number): string {
  const bytes = Math.max(0, Math.trunc(Number(value) || 0));
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function SettingsSection({
  title,
  extra,
  children,
}: {
  title: string;
  extra?: ComponentChildren;
  children: ComponentChildren;
}): VNode {
  return (
    <section class="gi-settings-section">
      {extra}
      <div class="gi-settings-section-head">
        <h3>{title}</h3>
      </div>
      {children}
    </section>
  );
}

export function SettingsGroup({
  groupKey,
  title,
  items,
}: {
  groupKey: SettingsGroupKey;
  title: string;
  items: readonly (VNode | null | false | undefined)[];
}): VNode {
  const visible = items.filter((item): item is VNode => Boolean(item));
  return (
    <section
      class="gi-settings-group"
      data-settings-group={groupKey}
      aria-label={title}
    >
      <h2 class="gi-settings-group-head">{title}</h2>
      <div class="gi-settings-group-card">
        {visible.map((item, index) => (
          <Fragment key={item.key ?? index}>
            {index > 0 ? (
              <hr class="gi-settings-divider" aria-hidden="true" />
            ) : null}
            {item}
          </Fragment>
        ))}
      </div>
    </section>
  );
}
