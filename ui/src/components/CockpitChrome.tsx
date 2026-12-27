/** @jsxImportSource preact */
/**
 * Preact chrome components for the cockpit shell:
 * - `SessionSwitcherMenu` (header title button + recent-session popover)
 * - `UnboundSessionPicker` (calm waiting-to-bind card + session picker)
 * - `GraphSectionHeader` & `CockpitShell` (page layout, inline graph header, toast)
 */

import type { ComponentChildren, VNode } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n";
import {
  normalizeHostId,
  type CockpitRecentSession,
} from "../cockpit/cockpitContract";

export function normalizedProjectRoot(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

function recentProjectTag(
  session: CockpitRecentSession,
  currentProjectRoot: string | null | undefined,
): string {
  const current = normalizedProjectRoot(currentProjectRoot);
  const root = normalizedProjectRoot(session.projectRoot);
  if (!root || !current || root === current) return "";
  const name = session.projectName.trim();
  if (name) return name;
  const parts = root.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function hostBadgeLabel(hostId?: string | null): string {
  const normalized = normalizeHostId(hostId);
  if (normalized === "codex") return "Codex";
  if (normalized === "agy") return "AGY";
  if (normalized) return normalized.slice(0, 1).toUpperCase() + normalized.slice(1);
  return "";
}

function shouldShowHostBadges(
  sessions: readonly CockpitRecentSession[],
): boolean {
  const hosts = new Set<string>();
  for (const session of sessions) {
    const normalized = normalizeHostId(session.hostId);
    if (normalized) hosts.add(normalized);
  }
  if (hosts.size > 1) return true;
  for (const host of hosts) {
    if (host !== "agy") return true;
  }
  return false;
}

export interface UnboundSessionPickerProps {
  recentSessions: readonly CockpitRecentSession[];
  currentProjectRoot?: string | null;
  hostId?: string;
  onSelectSession?: (conversationId: string, projectRoot: string | null) => void;
}

/**
 * Calm "waiting to bind" card for a manually opened (`+` menu) side panel.
 *
 * Until the host reports a live owning conversation, the panel must never paint
 * another session's scorecard / Star Map / Git Graph.
 */
export function UnboundSessionPicker({
  recentSessions,
  currentProjectRoot = null,
  hostId = "agy",
  onSelectSession,
}: UnboundSessionPickerProps): VNode {
  const normalizedHost = normalizeHostId(hostId);
  const showHostBadges = shouldShowHostBadges(recentSessions);
  const bodyKey =
    normalizedHost === "codex"
      ? "unbound.bodyCodex"
      : !normalizedHost || normalizedHost === "agy"
        ? "unbound.body"
        : "unbound.bodyGeneric";
  return (
    <section
      class="gi-unbound"
      data-unbound-card=""
      role="status"
      aria-live="polite"
    >
      <div class="gi-unbound-pulse" aria-hidden="true">
        <span />
      </div>
      <h2 class="gi-unbound-title">{t("unbound.title")}</h2>
      <p class="gi-unbound-body">{t(bodyKey)}</p>
      {recentSessions.length > 0 ? (
        <>
          <div class="gi-unbound-pick">{t("unbound.pick")}</div>
          <div class="gi-unbound-list">
            {recentSessions.map((entry) => {
              const tag = recentProjectTag(entry, currentProjectRoot);
              const entryHost = normalizeHostId(entry.hostId);
              const hostBadge = showHostBadges ? hostBadgeLabel(entryHost) : "";
              return (
                <button
                  key={entry.conversationId}
                  class="gi-unbound-session"
                  type="button"
                  data-unbound-session={entry.conversationId}
                  data-unbound-project={entry.projectRoot}
                  onClick={(event) => {
                    event.preventDefault();
                    onSelectSession?.(
                      entry.conversationId,
                      entry.projectRoot || null,
                    );
                  }}
                >
                  <span class="gi-unbound-session-title" title={entry.title}>
                    {entry.title}
                  </span>
                  {hostBadge ? (
                    <span
                      class={`gi-session-host${entryHost === "codex" ? " is-codex" : ""}`}
                      data-session-host={entryHost}
                    >
                      {hostBadge}
                    </span>
                  ) : null}
                  {tag ? (
                    <span
                      class="gi-unbound-session-project"
                      title={entry.projectRoot}
                    >
                      {tag}
                    </span>
                  ) : null}
                  {entry.jobCount > 0 ? (
                    <span class="gi-unbound-session-count mono">
                      {t("session.jobCount", { n: entry.jobCount })}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </>
      ) : null}
    </section>
  );
}

export interface SessionSwitcherMenuProps {
  title: string;
  buttonTitle?: string;
  activeConversationId: string;
  recentSessions: readonly CockpitRecentSession[];
  currentProjectRoot?: string | null;
  unbound?: boolean;
  open: boolean;
  onlyCurrentProject: boolean;
  onToggleOpen?: () => void;
  onToggleProjectFilter?: () => void;
  onSelectAuto?: () => void;
  onSelectSession?: (conversationId: string, projectRoot: string | null) => void;
}

export function SessionSwitcherMenu({
  title,
  buttonTitle,
  activeConversationId,
  recentSessions,
  currentProjectRoot = null,
  unbound = false,
  open,
  onlyCurrentProject,
  onToggleOpen,
  onToggleProjectFilter,
  onSelectAuto,
  onSelectSession,
}: SessionSwitcherMenuProps): VNode {
  const auto = activeConversationId === "" && !unbound;
  const currentRoot = normalizedProjectRoot(currentProjectRoot);
  const distinctProjects = new Set(
    recentSessions
      .map((session) => normalizedProjectRoot(session.projectRoot))
      .filter(Boolean),
  );
  const hasMultipleProjects = distinctProjects.size > 1 && Boolean(currentRoot);
  const showHostBadges = shouldShowHostBadges(recentSessions);
  const filterActive = hasMultipleProjects && onlyCurrentProject;
  const visibleSessions = filterActive
    ? recentSessions.filter((session) => {
        const active =
          session.active || activeConversationId === session.conversationId;
        return (
          active || normalizedProjectRoot(session.projectRoot) === currentRoot
        );
      })
    : recentSessions;

  return (
    <>
      <button
        class="side-session-title"
        type="button"
        data-session-toggle=""
        aria-haspopup="menu"
        aria-expanded={open ? "true" : "false"}
        title={buttonTitle}
        onClick={(event) => {
          event.preventDefault();
          onToggleOpen?.();
        }}
      >
        <span class="side-session-label">{title}</span>
        <span class="side-session-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      <div
        class="gi-session-popover"
        data-session-popover=""
        role="menu"
        hidden={!open}
      >
        {!unbound ? (
          <>
            <button
              class={`gi-session-option${auto ? " is-active" : ""}`}
              type="button"
              role="menuitemradio"
              aria-checked={auto ? "true" : "false"}
              data-session-auto=""
              onClick={(event) => {
                event.preventDefault();
                onSelectAuto?.();
              }}
            >
              <span class="gi-session-option-title">{t("session.auto")}</span>
              <span class="gi-session-check" aria-hidden="true">
                {auto ? "✓" : ""}
              </span>
            </button>
            <div class="gi-session-divider" role="separator" />
          </>
        ) : null}
        <div class="gi-session-heading-row">
          <span class="gi-session-heading">{t("session.recent")}</span>
          {hasMultipleProjects ? (
            <button
              class={`gi-session-filter${filterActive ? " is-active" : ""}`}
              type="button"
              data-session-project-filter=""
              aria-pressed={filterActive ? "true" : "false"}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onToggleProjectFilter?.();
              }}
            >
              {filterActive
                ? t("session.filterCurrentProject")
                : t("session.filterAllProjects")}
            </button>
          ) : null}
        </div>
        {visibleSessions.length > 0 ? (
          visibleSessions.map((session) => {
            const active =
              session.active || activeConversationId === session.conversationId;
            const tag = recentProjectTag(session, currentProjectRoot);
            const sessionHost = normalizeHostId(session.hostId);
            const hostBadge = showHostBadges ? hostBadgeLabel(sessionHost) : "";
            const alertCount = session.attentionCount ?? 0;
            const runningCount = session.runningCount ?? 0;
            return (
              <button
                key={session.conversationId}
                class={`gi-session-option${active ? " is-active" : ""}`}
                type="button"
                role="menuitemradio"
                aria-checked={active ? "true" : "false"}
                data-session-id={session.conversationId}
                data-session-project={session.projectRoot}
                onClick={(event) => {
                  event.preventDefault();
                  onSelectSession?.(
                    session.conversationId,
                    session.projectRoot ?? null,
                  );
                }}
              >
                {alertCount > 0 ? (
                  <span
                    class="gi-session-dot is-alert"
                    data-session-status="alert"
                    title={t("session.status.alert")}
                    aria-label={t("session.status.alert")}
                  />
                ) : runningCount > 0 ? (
                  <span
                    class="gi-session-dot is-running"
                    data-session-status="running"
                    title={t("session.status.running")}
                    aria-label={t("session.status.running")}
                  />
                ) : null}
                <span class="gi-session-option-title" title={session.title}>
                  {session.title}
                </span>
                {hostBadge ? (
                  <span
                    class={`gi-session-host${sessionHost === "codex" ? " is-codex" : ""}`}
                    data-session-host={sessionHost}
                  >
                    {hostBadge}
                  </span>
                ) : null}
                {tag ? (
                  <span class="gi-session-project" title={session.projectRoot}>
                    {tag}
                  </span>
                ) : null}
                {session.jobCount > 0 ? (
                  <span
                    class="gi-session-badge mono"
                    title={t("session.jobCount", { n: session.jobCount })}
                  >
                    {session.jobCount}
                  </span>
                ) : null}
                <span class="gi-session-check" aria-hidden="true">
                  {active ? "✓" : ""}
                </span>
              </button>
            );
          })
        ) : (
          <div class="gi-session-empty">{t("session.none")}</div>
        )}
      </div>
    </>
  );
}

export interface SessionSwitcherProps {
  title: string;
  activeConversationId: string;
  recentSessions: readonly CockpitRecentSession[];
  currentProjectRoot?: string | null;
  unbound?: boolean;
  onSelect: (conversationId: string | null, projectRoot?: string | null) => void;
}

/**
 * Pure Preact header session switcher: clickable title plus a compact popover
 * with the unbound reset, multi-project filter, Escape close, and click-outside.
 */
export function SessionSwitcher({
  title,
  activeConversationId,
  recentSessions,
  currentProjectRoot = null,
  unbound = false,
  onSelect,
}: SessionSwitcherProps): VNode {
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [onlyCurrentProject, setOnlyCurrentProject] = useState(false);

  const trimmedActiveId = activeConversationId.trim();
  const displayTitle =
    unbound === true ? t("unbound.title") : title.trim() || t("app.session");
  const buttonTitle = `${displayTitle} · ${t("session.switch")}`;

  const currentRoot = normalizedProjectRoot(currentProjectRoot);
  const distinctProjects = new Set(
    recentSessions
      .map((session) => normalizedProjectRoot(session.projectRoot))
      .filter(Boolean),
  );
  const hasMultipleProjects = distinctProjects.size > 1 && Boolean(currentRoot);
  const effectiveOnlyCurrentProject = hasMultipleProjects
    ? onlyCurrentProject
    : false;

  useLayoutEffect(() => {
    if (!hasMultipleProjects) setOnlyCurrentProject(false);
  }, [hasMultipleProjects]);

  useLayoutEffect(() => {
    if (!open) return;
    const root = rootRef.current;
    const doc =
      root?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    const onDocumentClick = (event: Event): void => {
      if (event.target instanceof Node && root?.contains(event.target)) return;
      setOpen(false);
    };
    doc?.addEventListener("click", onDocumentClick);
    const first = root?.querySelector<HTMLElement>(
      "[data-session-popover] [data-session-auto], [data-session-popover] [data-session-id]",
    );
    first?.focus({ preventScroll: true });
    return () => {
      doc?.removeEventListener("click", onDocumentClick);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      class="gi-session-switcher"
      style="display:flex;min-width:0;flex:1 1 auto;align-items:center;position:relative"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          setOpen(false);
          rootRef.current
            ?.querySelector<HTMLButtonElement>("[data-session-toggle]")
            ?.focus();
        }
      }}
    >
      <SessionSwitcherMenu
        title={displayTitle}
        buttonTitle={buttonTitle}
        activeConversationId={trimmedActiveId}
        recentSessions={recentSessions}
        currentProjectRoot={currentProjectRoot}
        unbound={unbound}
        open={open}
        onlyCurrentProject={effectiveOnlyCurrentProject}
        onToggleOpen={() => setOpen((prev) => !prev)}
        onToggleProjectFilter={() => setOnlyCurrentProject((prev) => !prev)}
        onSelectAuto={() => {
          setOpen(false);
          onSelect(null);
        }}
        onSelectSession={(conversationId, projectRoot) => {
          setOpen(false);
          onSelect(conversationId, projectRoot);
        }}
      />
    </div>
  );
}

export interface GraphSectionHeaderProps {
  open: boolean;
  taskCount: number;
  onToggle?: () => void;
}

export function GraphSectionHeader({
  open,
  taskCount,
  onToggle,
}: GraphSectionHeaderProps): VNode {
  return (
    <button
      class="gi-inline-graph-head"
      type="button"
      data-graph-accordion-toggle=""
      aria-expanded={open ? "true" : "false"}
      onClick={(event) => {
        event.preventDefault();
        onToggle?.();
      }}
    >
      <span class="gi-inline-graph-title" data-graph-accordion-title="">
        {`⎇ ${t("graph.title")}`}
      </span>
      <span class="gi-inline-graph-meta mono" data-graph-accordion-meta="">
        {t("graph.taskCount", { n: taskCount })}
      </span>
      <span
        class="gi-inline-graph-chevron"
        data-graph-accordion-chevron=""
        aria-hidden="true"
      >
        ▾
      </span>
    </button>
  );
}

export interface CockpitShellProps {
  mode: "drawer" | "embedded";
  hostId?: string;
  unbound: boolean;
  recentSessions: readonly CockpitRecentSession[];
  currentProjectRoot?: string | null;
  graphOpen: boolean;
  taskCount: number;
  toastMessage: string;
  toastVisible: boolean;
  settingsOpen?: boolean;
  scorecard?: ComponentChildren;
  starMap?: ComponentChildren;
  graph?: ComponentChildren;
  settings?: ComponentChildren;
  onToggleGraph?: () => void;
  onSelectUnboundSession?: (
    conversationId: string,
    projectRoot: string | null,
  ) => void;
}

export function CockpitShell({
  mode,
  hostId = "agy",
  unbound,
  recentSessions,
  currentProjectRoot = null,
  graphOpen,
  taskCount,
  toastMessage,
  toastVisible,
  settingsOpen = false,
  scorecard,
  starMap,
  graph,
  settings,
  onToggleGraph,
  onSelectUnboundSession,
}: CockpitShellProps): VNode {
  return (
    <>
      <div class={mode === "embedded" ? "gi-embedded-shell" : "gi-dock"}>
        <div class="gi-page" data-drawer-body="">
          <div class="gi-unbound-host" data-page-unbound="" hidden={!unbound}>
            {unbound ? (
              <UnboundSessionPicker
                recentSessions={recentSessions}
                currentProjectRoot={currentProjectRoot}
                hostId={hostId}
                onSelectSession={onSelectUnboundSession}
              />
            ) : null}
          </div>
          <div class="gi-scorecard-slot" data-page-scorecard="">
            {!unbound ? scorecard : null}
          </div>
          <div class="gi-page-topo" data-page-topo="" hidden={unbound}>
            {!unbound ? starMap : null}
          </div>
          <section
            class={`gi-inline-graph${graphOpen ? " is-open" : ""}`}
            data-inline-graph=""
            hidden={unbound}
          >
            <GraphSectionHeader
              open={graphOpen}
              taskCount={taskCount}
              onToggle={onToggleGraph}
            />
            <div class="gi-page-graph" data-page-graph="" hidden={!graphOpen}>
              {!unbound ? graph : null}
            </div>
          </section>
        </div>
      </div>
      <div
        class="gi-settings-host"
        data-settings-host=""
        hidden={!settingsOpen}
      >
        {settings}
      </div>
      <div
        class="gi-toast"
        data-toast=""
        role="status"
        aria-live="polite"
        hidden={!toastVisible}
      >
        {toastMessage}
      </div>
    </>
  );
}
