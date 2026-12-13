import type { Granularity } from "./contract";
import {
  escapeHtml,
  formatCost,
  formatCount,
  formatElapsedCompact,
  formatPercent,
  formatTokens,
  reviewLabel,
} from "./format";
import {
  jobElapsed,
  jobTitle,
  phaseLabel,
  sideStatusLabel,
  statusKind,
  summaryPreview,
  vendorLabel,
} from "./labels";
import type { ActiveProject, Job } from "./model";
import { mountOrbs, renderOrb, updateOrb } from "./orbs";
import { CockpitController, SessionSwitcher } from "./cockpit/cockpitView";
import type { CockpitAdapter, CockpitState } from "./cockpit/cockpitContract";
import type { TelemetrySource } from "./cockpit/httpClient";
import { StatsView } from "./statsView";
import { onLanguageChange, t } from "./i18n";
import { TrajectoryView } from "./trajectoryView";
import { SIDE_SETTINGS_ICON } from "./sidePanelIcons";

export type InspectorTab = "overview" | "files" | "logs";
export type SidePanelTab = "flow" | "trajectory" | "stats";

export interface SidePanelView {
  jobs: Job[];
  visibleJobs: Job[];
  activeProject: ActiveProject;
  projectRoot?: string | null;
  projectPinned?: boolean;
  granularity: Granularity;
  selectedJob: Job | null;
  selectedTab: InspectorTab;
  hostCanMessage: boolean;
  busyActions: ReadonlySet<string>;
  armedAction: string | null;
  notice: string;
  noticeKind: "info" | "success" | "danger";
  toolError: string;
  /** Pre-normalized cockpit state pushed by the host, when available. */
  cockpitState?: CockpitState | null;
  /** Adapter that lets the embedded cockpit drive the host (0-Token actions). */
  cockpitAdapter?: CockpitAdapter;
  /** Top-level side-panel tab: the cockpit, trajectory ledger, or stats. */
  activeTab?: SidePanelTab;
  /** Host callback when the user switches top-level tabs. */
  onTabChange?: (tab: SidePanelTab) => void;
  /** HTTP telemetry channel shared by Trajectory and Statistics. */
  telemetry?: TelemetrySource | null;
  /** Exact active conversation; empty means this manual panel is unbound. */
  activeConversationId?: string;
  /** Session switcher/card selection: focus an id, null returns to unbound. */
  onSelectConversation?: (
    conversationId: string | null,
    projectRoot?: string | null,
  ) => void;
  /** Error-banner action: re-run boot/session reconciliation. */
  onRetry?: () => void;
}

/* ------------------------------------------------------------------ *
 * Shared copy helpers — natural Chinese, never raw internal slugs
 * ------------------------------------------------------------------ */

function cleanLoopReason(job: Job): string {
  const raw = job.loopWarningReason
    .replace(/\s*\[[^\]]*\]\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const fallback =
    job.loopHealth === "tripped"
      ? t("side.detail.loopTrippedReason")
      : t("side.detail.loopWarningReason");
  // Drop internal English/slug payloads rather than leaking implementation detail.
  if (!raw || /^[\x00-\x7F\s\-_.,:;!?()[\]/|]+$/.test(raw)) return fallback;
  return raw;
}

/* ------------------------------------------------------------------ *
 * Detail view
 * ------------------------------------------------------------------ */

function detailMeta(job: Job): string {
  return [
    vendorLabel(job.vendor),
    job.modelLabel,
    t("side.detail.stageSuffix", { phase: phaseLabel(job.phase) }),
    t("side.detail.elapsedSuffix", { duration: formatElapsedCompact(jobElapsed(job)) }),
  ].filter(Boolean).join(" · ");
}

function fileCount(job: Job): number {
  return job.verification?.diffScope?.filesChanged ?? job.changedFiles.length;
}

function tabsMarkup(job: Job, selected: InspectorTab): string {
  const count = fileCount(job);
  const tabs: { key: InspectorTab; label: string }[] = [
    { key: "overview", label: t("side.detail.tab.overview") },
    { key: "files", label: t("side.detail.tab.files") },
    { key: "logs", label: t("side.detail.tab.logs") },
  ];
  return tabs
    .map(({ key, label }) => {
      const countMark = key === "files" ? `<span class="detail-tab-count" data-detail-file-count>${count ? ` (${count})` : ""}</span>` : "";
      return `<button class="detail-tab${selected === key ? " is-active" : ""}" type="button" role="tab" data-inspector-tab="${key}" aria-selected="${selected === key}">${label}${countMark}</button>`;
    })
    .join("");
}

function actionButton(
  key: string,
  label: string,
  view: SidePanelView,
  job: Job,
  tone: "normal" | "danger" | "quiet" = "normal",
): string {
  const busy = view.busyActions.has(`${job.id}:${key}`);
  const armed = view.armedAction === `${job.id}:${key}`;
  const attr = key === "cross_review" ? `data-request-review="${escapeHtml(job.id)}"` : `data-action="${key}" data-job-id="${escapeHtml(job.id)}"`;
  const toneClass = tone === "danger" ? " is-danger" : tone === "quiet" ? " is-quiet" : "";
  return `<button class="detail-action${toneClass}${armed ? " armed" : ""}" type="button" ${attr} ${busy ? "disabled" : ""}>${busy ? t("side.detail.processing") : armed ? t("side.detail.confirmAgain") : label}</button>`;
}

function actionsMarkup(job: Job, view: SidePanelView): string {
  const kind = statusKind(job.status);
  const buttons: string[] = [];
  if (kind === "running") buttons.push(actionButton("cancel", t("side.detail.cancel"), view, job, "danger"));
  if (kind === "done" && job.worktreeStatus === "isolated") {
    buttons.push(actionButton("merge_worktree", t("side.detail.merge"), view, job));
  }
  if (job.worktreeStatus === "isolated" && kind !== "running") {
    buttons.push(actionButton("cleanup_worktree", t("side.detail.cleanup"), view, job, "quiet"));
  }
  const review = job.verification?.review;
  const role = job.role.toLowerCase();
  if (kind === "done" && role === "implementer" && !review?.crossReviewed && view.hostCanMessage) {
    buttons.push(actionButton("cross_review", t("side.detail.crossReview"), view, job));
  }
  return buttons.join("");
}

function detailShellMarkup(job: Job, view: SidePanelView): string {
  return `
    <div class="detail-subheader">
      <button class="detail-back" type="button" data-back-overview>${escapeHtml(t("side.detail.back"))}</button>
      <span class="detail-state state-${statusKind(job.status)}${
        job.loopHealth === "tripped" ? " is-tripped" : job.loopHealth === "warning" ? " is-warning" : ""
      }" data-detail-status>${escapeHtml(sideStatusLabel(job))}</span>
    </div>
    <div class="detail-hero">
      <div class="detail-orb">${renderOrb({ state: job.orbState, vendor: job.vendor, provider: job.modelProvider, size: 38, key: `detail:${job.id}` })}</div>
      <div class="detail-hero-copy">
        <h2 class="detail-title" data-detail-title>${escapeHtml(jobTitle(job))}</h2>
        <div class="detail-meta" data-detail-meta>${escapeHtml(detailMeta(job))}</div>
      </div>
    </div>
    <div class="detail-actions" data-detail-actions>${actionsMarkup(job, view)}</div>
    <div class="detail-tabs" role="tablist" aria-label="${escapeHtml(t("side.detail.aria"))}">${tabsMarkup(job, view.selectedTab)}</div>
    <div class="detail-panel" data-inspector-panel></div>`;
}

function kvMarkup(label: string, key: string, value: string, title = ""): string {
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
  return `<div class="detail-kv"><span>${escapeHtml(label)}</span><strong class="mono" data-detail-tel="${key}"${titleAttr}>${escapeHtml(value)}</strong></div>`;
}

function telemetryValues(job: Job): Record<string, string> {
  const telemetry = job.telemetry;
  if (!telemetry?.hasData) {
    return { input: "—", cached: "—", net: "—", output: "—", turns: "—", cost: "—" };
  }
  const costText =
    telemetry.costUsd !== null
      ? `${formatCount(telemetry.totalErrors)} / ${formatCost(telemetry.costUsd)}`
      : t("side.detail.errorsOnly", { n: formatCount(telemetry.totalErrors) });
  return {
    input: formatTokens(telemetry.inputTokens),
    cached: formatPercent(telemetry.cacheHitRate),
    net: formatTokens(telemetry.netNewInputTokens),
    output: formatTokens(telemetry.outputTokens),
    turns: `${formatCount(telemetry.turns)} / ${formatCount(telemetry.toolCalls)}`,
    cost: costText,
  };
}

/**
 * Objective verification evidence for the detail view.
 *
 * There is no verification checklist or gate badge: the backend does not guess
 * `tests`/`typecheck`/`build` results from stdout. A reviewer needs the diff the
 * job produced and, when dispatched, who reviewed it.
 */
function checksMarkup(job: Job): string {
  const verification = job.verification;
  if (!verification) return `<div class="detail-empty">${escapeHtml(t("side.detail.noVerification"))}</div>`;
  const rows: string[] = [];
  const scope = verification.diffScope;
  if (scope) {
    const outside = scope.outsideAllowedPaths;
    const value = `${t("side.detail.filesCount", { n: formatCount(scope.filesChanged) })} · +${formatCount(scope.insertions)} / -${formatCount(scope.deletions)}`;
    rows.push(
      factRow(
        t("side.detail.scope"),
        value,
        outside.length ? t("side.detail.outside", { paths: outside.join(", ") }) : "",
        outside.length > 0,
      ),
    );
  }
  const review = verification.review;
  if (review && review.status !== "not_required") {
    const reviewer = review.reviewerExecutor || "AGY";
    rows.push(
      factRow(
        t("side.detail.crossReview"),
        `${reviewer} · ${reviewLabel(review.status)}`,
        review.summary || "",
      ),
    );
  } else {
    rows.push(factRow(t("side.detail.crossReview"), t("side.detail.notCrossReviewed")));
  }
  if (!rows.length) return `<div class="detail-empty">${escapeHtml(t("side.detail.noChecks"))}</div>`;
  return rows.join("");
}

/** One neutral, factual row: no ✓/✕ verdict, only real evidence. */
function factRow(label: string, value: string, detail = "", attention = false): string {
  const detailMark = detail
    ? `<span class="detail-check-detail" title="${escapeHtml(detail)}">${escapeHtml(detail)}</span>`
    : "";
  return `
    <div class="detail-check" data-status="${attention ? "attention" : "fact"}">
      <span class="detail-check-icon" aria-hidden="true">·</span>
      <span class="detail-check-label">${escapeHtml(label)}</span>
      <span class="detail-check-state">${escapeHtml(value)}</span>
      ${detailMark}
    </div>`;
}

function checksSignature(job: Job): string {
  const verification = job.verification;
  return JSON.stringify({
    diff: verification?.diffScope ?? null,
    review: verification?.review ?? null,
  });
}

function filesSignature(job: Job): string {
  return JSON.stringify({ files: job.changedFiles, diff: job.verification?.diffScope ?? null });
}

function fileStatus(file: { status: string }): { mark: string; className: string } {
  const raw = (file.status || "M").trim().toUpperCase();
  if (raw.startsWith("A") || raw.includes("ADD")) return { mark: "A", className: "is-added" };
  if (raw.startsWith("D") || raw.includes("DEL")) return { mark: "D", className: "is-deleted" };
  if (raw.startsWith("R") || raw.includes("REN")) return { mark: "R", className: "is-modified" };
  return { mark: "M", className: "is-modified" };
}

function filesMarkup(job: Job): string {
  const scope = job.verification?.diffScope;
  const files = job.changedFiles;
  const header = scope
    ? `${t("side.detail.filesCount", { n: formatCount(scope.filesChanged) })} · +${formatCount(scope.insertions)} / -${formatCount(scope.deletions)}`
    : t("side.detail.filesCount", { n: formatCount(files.length) });
  const headerMarkup = `<div class="detail-files-header mono">${escapeHtml(header)}</div>`;
  if (!files.length) return `${headerMarkup}<div class="detail-empty">${escapeHtml(t("side.detail.noFiles"))}</div>`;
  const rows = files
    .map((file) => {
      const status = fileStatus(file);
      const diff = [
        file.additions === null ? "" : `<b class="diff-add">+${formatCount(file.additions)}</b>`,
        file.deletions === null ? "" : `<b class="diff-del">-${formatCount(file.deletions)}</b>`,
      ]
        .filter(Boolean)
        .join("");
      return `
        <div class="detail-file">
          <span class="file-status ${status.className}">${status.mark}</span>
          <code class="file-path">${escapeHtml(file.path)}</code>
          <span class="file-diff">${diff}</span>
        </div>`;
    })
    .join("");
  return `${headerMarkup}<div class="detail-file-list">${rows}</div>`;
}

function renderMarkdownLite(source: string): string {
  const escaped = escapeHtml(source.trim());
  if (!escaped) return "";
  const inline = (text: string): string =>
    text
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  const html: string[] = [];
  let list: "ul" | "ol" | null = null;
  let paragraph: string[] = [];
  const flushParagraph = (): void => {
    if (paragraph.length) {
      html.push(`<p>${inline(paragraph.join(" "))}</p>`);
      paragraph = [];
    }
  };
  const closeList = (): void => {
    if (list) {
      html.push(`</${list}>`);
      list = null;
    }
  };
  for (const rawLine of escaped.split("\n")) {
    const line = rawLine.replace(/\s+$/, "");
    if (!line.trim()) {
      flushParagraph();
      closeList();
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      closeList();
      html.push(`<h4>${inline(heading[2])}</h4>`);
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    if (bullet) {
      flushParagraph();
      if (list !== "ul") {
        closeList();
        html.push("<ul>");
        list = "ul";
      }
      html.push(`<li>${inline(bullet[1])}</li>`);
      continue;
    }
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ordered) {
      flushParagraph();
      if (list !== "ol") {
        closeList();
        html.push("<ol>");
        list = "ol";
      }
      html.push(`<li>${inline(ordered[1])}</li>`);
      continue;
    }
    closeList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  closeList();
  return html.join("");
}

function overviewPanelMarkup(job: Job): string {
  const telemetry = job.telemetry;
  const values = telemetryValues(job);
  const calloutActive = job.loopHealth !== "ok";
  const calloutTone = job.loopHealth === "tripped" ? " is-tripped" : "";
  const calloutTitle =
    job.loopHealth === "tripped" ? t("labels.loopTripped") : t("labels.loopWarning");
  const cacheTitle = telemetry?.hasData
    ? t("side.detail.cacheTitle", { tokens: formatTokens(telemetry.cachedInputTokens) })
    : "";
  return `
    <div class="detail-callout${calloutTone}" data-detail-callout ${calloutActive ? "" : "hidden"}>
      <strong data-detail-callout-title>${calloutTitle}</strong>
      <span data-detail-callout-reason>${escapeHtml(cleanLoopReason(job))}</span>
    </div>
    <section class="detail-section">
      <div class="detail-section-title">${escapeHtml(t("side.detail.telemetry"))}</div>
      <div class="detail-kv-grid">
        ${kvMarkup(t("side.detail.input"), "input", values.input)}
        ${kvMarkup(t("side.detail.cached"), "cached", values.cached, cacheTitle)}
        ${kvMarkup(t("side.detail.net"), "net", values.net)}
        ${kvMarkup(t("side.detail.output"), "output", values.output)}
        ${kvMarkup(t("side.detail.turnsCalls"), "turns", values.turns)}
        ${kvMarkup(t("side.detail.errorsCost"), "cost", values.cost)}
      </div>
    </section>
    <section class="detail-section">
      <div class="detail-section-title">${escapeHtml(t("side.detail.factsTitle"))}</div>
      <div class="detail-checks" data-detail-checks>${checksMarkup(job)}</div>
    </section>
    <section class="detail-section">
      <div class="detail-section-title">${escapeHtml(t("side.detail.summary"))}</div>
      <div class="markdown" data-detail-summary>${renderMarkdownLite(summaryPreview(job))}</div>
    </section>`;
}

function logText(job: Job): string {
  const chunks: string[] = [];
  if (job.logs.stdout.length) chunks.push(job.logs.stdout.join("\n"));
  if (job.logs.stderr.length) chunks.push(`[stderr]\n${job.logs.stderr.join("\n")}`);
  if (!chunks.length) return t("side.detail.noLogs");
  return chunks.join("\n\n").split("\n").slice(-200).join("\n");
}

function logsMarkup(job: Job): string {
  return `<pre class="detail-log" data-log-tail>${escapeHtml(logText(job))}</pre>`;
}

/* ------------------------------------------------------------------ *
 * Shell
 * ------------------------------------------------------------------ */

function shellMarkup(): string {
  return `
    <div class="side-shell" data-side-view="overview" data-top-tab="flow">
      <header class="side-topbar">
        <div class="side-session" data-session-switcher data-session-title></div>
        <div class="side-topbar-right">
          <button class="side-session-mode" type="button" role="switch" aria-checked="false" data-session-mode hidden></button>
          <button class="side-gear" type="button" data-side-settings aria-label="${t("view.settings")}" title="${t("view.settings")}">${SIDE_SETTINGS_ICON}</button>
        </div>
      </header>
      <nav class="side-tabs" data-side-tabs role="tablist" aria-label="${t("view.settings")}" hidden>
        <button type="button" class="side-tab is-active" role="tab" aria-selected="true" data-side-tab="flow">${t("tab.cockpit")}</button>
        <button type="button" class="side-tab" role="tab" aria-selected="false" data-side-tab="trajectory">${t("tab.trajectory")}</button>
        <button type="button" class="side-tab" role="tab" aria-selected="false" data-side-tab="stats">${t("tab.stats")}</button>
      </nav>
      <div class="side-body" data-side-body>
        <section class="side-cockpit" data-side-cockpit aria-label="${escapeHtml(t("side.detail.cockpitAria"))}"></section>
        <div class="side-loading" data-side-loading>${t("common.loading")}</div>
        <div class="side-message-slot" data-side-messages></div>
        <div class="side-view side-detail" data-side-detail hidden></div>
        <div class="side-view side-trajectory" data-side-trajectory hidden></div>
        <div class="side-view side-stats" data-side-stats hidden></div>
      </div>
    </div>`;
}

export class SidePanel {
  private readonly root: HTMLElement;
  private readonly shell: HTMLElement;
  private readonly body: HTMLElement;
  private readonly detail: HTMLElement;
  private readonly sessionSwitcher: SessionSwitcher;
  private readonly loading: HTMLElement;
  private sessionSelectHandler:
    | ((conversationId: string | null, projectRoot?: string | null) => void)
    | undefined;
  private readonly messages: HTMLElement;
  private readonly cockpitSlot: HTMLElement;
  private readonly sessionModeBtn: HTMLButtonElement;
  private readonly settingsBtn: HTMLButtonElement;
  private sessionModeBusy = false;
  private readonly tabBar: HTMLElement;
  private readonly trajectorySlot: HTMLElement;
  private readonly statsSlot: HTMLElement;
  private cockpit: CockpitController | null = null;
  private cockpitAdapter: CockpitAdapter | null = null;
  /** Shared telemetry channel for trajectory/stats; context telemetry lives on the Brain Orb. */
  private panelTelemetry: TelemetrySource | null = null;
  private panelRoot: string | null = null;
  private panelProjectPinned = false;
  private panelConversationId: string | null = null;
  private currentTab: SidePanelTab = "flow";
  private developerToolsEnabled = false;
  private settingsOpen = false;
  private onTabChange: ((tab: SidePanelTab) => void) | undefined;
  private onRetry: (() => void) | undefined;
  private trajectory: TrajectoryView | null = null;
  private stats: StatsView | null = null;
  private lastView: SidePanelView | null = null;
  private readonly unsubscribeLanguage: () => void;

  private detailOpen = false;
  private detailJobId = "";
  private detailTab: InspectorTab | null = null;
  private detailPanelKey = "";
  private checksKey = "";
  private summaryKey: string | null = null;
  private filesKey = "";
  private logValue = "";

  constructor(root: HTMLElement) {
    this.root = root;
    root.innerHTML = shellMarkup();
    const shell = root.querySelector<HTMLElement>(".side-shell");
    const body = root.querySelector<HTMLElement>("[data-side-body]");
    const detail = root.querySelector<HTMLElement>("[data-side-detail]");
    const sessionSwitcherRoot = root.querySelector<HTMLElement>("[data-session-switcher]");
    const loading = root.querySelector<HTMLElement>("[data-side-loading]");
    const messages = root.querySelector<HTMLElement>("[data-side-messages]");
    const cockpitSlot = root.querySelector<HTMLElement>("[data-side-cockpit]");
    const sessionModeBtn = root.querySelector<HTMLButtonElement>("[data-session-mode]");
    const settingsBtn = root.querySelector<HTMLButtonElement>("[data-side-settings]");
    const tabBar = root.querySelector<HTMLElement>("[data-side-tabs]");
    const trajectorySlot = root.querySelector<HTMLElement>("[data-side-trajectory]");
    const statsSlot = root.querySelector<HTMLElement>("[data-side-stats]");
    if (
      !shell ||
      !body ||
      !detail ||
      !sessionSwitcherRoot ||
      !loading ||
      !messages ||
      !cockpitSlot ||
      !sessionModeBtn ||
      !settingsBtn ||
      !tabBar ||
      !trajectorySlot ||
      !statsSlot
    ) {
      throw new Error("Side panel shell could not be mounted");
    }
    this.shell = shell;
    this.body = body;
    this.detail = detail;
    this.sessionSwitcher = new SessionSwitcher(
      sessionSwitcherRoot,
      (conversationId, projectRoot) =>
        this.sessionSelectHandler?.(conversationId, projectRoot),
    );
    this.loading = loading;
    this.messages = messages;
    this.cockpitSlot = cockpitSlot;
    this.sessionModeBtn = sessionModeBtn;
    this.settingsBtn = settingsBtn;
    this.tabBar = tabBar;
    this.trajectorySlot = trajectorySlot;
    this.statsSlot = statsSlot;
    sessionModeBtn.addEventListener("click", () => void this.toggleSessionMode());
    settingsBtn.addEventListener("click", () => this.cockpit?.toggleSettings());
    messages.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!target.closest("[data-side-retry]")) return;
      event.preventDefault?.();
      this.onRetry?.();
    });
    this.unsubscribeLanguage = onLanguageChange(() => this.syncChromeLanguage());
    tabBar.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-side-tab]");
      const tab = button?.dataset.sideTab;
      if (tab !== "flow" && tab !== "trajectory" && tab !== "stats") return;
      this.setTab(tab);
      this.onTabChange?.(tab);
    });
  }

  /* --------------------------- cockpit ----------------------------- */

  private syncCockpit(view: SidePanelView): void {
    this.onTabChange = view.onTabChange;
    if (view.telemetry) {
      this.panelTelemetry = view.telemetry;
      this.trajectory?.setSource(view.telemetry);
      this.stats?.setSource(view.telemetry);
    }
    const projectRoot = view.projectRoot ?? view.activeProject.projectRoot ?? null;
    const projectPinned = Boolean(view.projectPinned);
    const session = view.cockpitState?.session;
    const conversationId = session?.conversationId ?? null;
    this.panelConversationId = conversationId;
    this.trajectory?.setConversation(conversationId);
    this.stats?.setConversation(conversationId);
    if (projectRoot !== this.panelRoot || projectPinned !== this.panelProjectPinned) {
      this.panelRoot = projectRoot;
      this.panelProjectPinned = projectPinned;
      this.cockpit?.setProjectRoot(projectRoot);
      this.trajectory?.setProjectRoot(projectRoot);
      this.stats?.setProjectRoot(projectRoot);
    }
    this.setTab(view.activeTab ?? this.currentTab);
    if (view.cockpitAdapter && view.cockpitState) {
      this.loading.hidden = true;
      if (!this.cockpit || this.cockpitAdapter !== view.cockpitAdapter) {
        this.cockpit?.dispose();
        this.cockpitAdapter = view.cockpitAdapter;
        this.cockpitSlot.replaceChildren();
        this.cockpitSlot.hidden = false;
        this.cockpit = new CockpitController(this.cockpitSlot, {
          mode: "embedded",
          adapter: view.cockpitAdapter,
          manualPolling: true,
          pollMs: 45_000,
          projectRoot: this.panelRoot,
          onSelectConversation: (conversationId, root) =>
            this.sessionSelectHandler?.(conversationId, root),
          onSettingsChanged: (patch) => this.applySettingsPatch(patch),
          onSettingsVisibilityChange: (open) => {
            this.settingsOpen = open;
            this.applyCockpitVisibility();
          },
        });
      }
      this.developerToolsEnabled = view.cockpitState.settings.developerToolsEnabled === true;
      this.cockpit.update(view.cockpitState);
      this.applyCockpitVisibility();
      return;
    }
    // No adapter/state yet. A failed boot must never leave the spinner up:
    // hide it and let the error banner (with its Retry action) own the body.
    this.cockpitSlot.hidden = true;
    this.loading.hidden = Boolean(view.selectedJob) || Boolean(view.toolError);
    this.applyCockpitVisibility();
  }

  /** Re-render static chrome labels after a live language switch. */
  private syncChromeLanguage(): void {
    this.settingsBtn.title = t("view.settings");
    this.settingsBtn.setAttribute("aria-label", t("view.settings"));
    const tabLabels: Record<string, string> = {
      flow: t("tab.cockpit"),
      trajectory: t("tab.trajectory"),
      stats: t("tab.stats"),
    };
    for (const button of this.tabBar.querySelectorAll<HTMLButtonElement>("[data-side-tab]")) {
      const key = button.dataset.sideTab ?? "";
      if (tabLabels[key]) button.textContent = tabLabels[key];
    }
    if (this.lastView) this.syncTopbar(this.lastView);
  }

  /** Developer Tools gates the whole Trajectory/Statistics tab bar. */
  private applyCockpitVisibility(): void {
    const flow = this.currentTab === "flow";
    this.root.classList.toggle("is-cockpit-only", flow && this.cockpitAdapter !== null);
    // Settings is a fixed overlay inside the cockpit slot; keep the slot
    // mounted even on Trajectory/Statistics so the gear always works there.
    this.cockpitSlot.hidden =
      (!flow && !this.settingsOpen) || this.cockpitAdapter === null || this.detailOpen;
    // Settings stay reachable from every tab so Developer Tools can be turned
    // back off while the user is on Trajectory/Statistics.
    this.settingsBtn.hidden = this.cockpitAdapter === null || this.detailOpen;
    this.tabBar.hidden = !this.developerToolsEnabled || this.cockpitAdapter === null;
    this.tabBar.style.display = this.developerToolsEnabled && this.cockpitAdapter !== null ? "" : "none";
  }

  /** Apply a settings toggle locally so the tab bar reacts before the host poll. */
  private applySettingsPatch(patch: Record<string, unknown>): void {
    if (!("developer_tools_enabled" in patch)) return;
    this.developerToolsEnabled = patch.developer_tools_enabled === true;
    if (!this.developerToolsEnabled && this.currentTab !== "flow") {
      this.setTab("flow");
    }
    this.applyCockpitVisibility();
  }

  /**
   * Switch the top-level tab without unmounting the others. The cockpit keeps
   * its poller and scroll state; trajectory/stats are created lazily and then
   * only refreshed when they become visible.
   */
  private setTab(requested: SidePanelTab): void {
    const tab: SidePanelTab =
      !this.developerToolsEnabled && requested !== "flow" ? "flow" : requested;
    const changed = tab !== this.currentTab;
    if (changed) {
      if (tab === "trajectory" && !this.trajectory) {
        this.trajectory = new TrajectoryView(this.trajectorySlot, {
          source: this.panelTelemetry,
          projectRoot: this.panelRoot,
          conversationId: this.panelConversationId,
        });
      }
      if (tab === "stats" && !this.stats) {
        this.stats = new StatsView(this.statsSlot, {
          source: this.panelTelemetry,
          projectRoot: this.panelRoot,
          conversationId: this.panelConversationId,
        });
      }
    }
    this.currentTab = tab;
    this.shell.dataset.topTab = tab;
    this.root.classList.toggle("is-trajectory-tab", tab === "trajectory");
    this.root.classList.toggle("is-stats-tab", tab === "stats");
    for (const button of this.tabBar.querySelectorAll<HTMLButtonElement>("[data-side-tab]")) {
      const active = button.dataset.sideTab === tab;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
    }
    const flow = tab === "flow";
    this.applyCockpitVisibility();
    this.detail.hidden = !flow || !this.detailOpen;
    this.messages.hidden = !flow;
    this.trajectorySlot.hidden = tab !== "trajectory";
    this.statsSlot.hidden = tab !== "stats";
    this.body.dataset.tab = tab;
    if (changed && tab === "trajectory") void this.trajectory?.refresh();
    if (changed && tab === "stats") void this.stats?.refresh();
  }

  dispose(): void {
    this.unsubscribeLanguage();
    this.sessionSwitcher.dispose();
    this.cockpit?.dispose();
    this.cockpit = null;
    this.trajectory?.dispose();
    this.trajectory = null;
    this.stats?.dispose();
    this.stats = null;
  }

  /** Reset conversation-scoped graph/star transient state (session switch). */
  resetTransient(): void {
    this.cockpit?.resetTransient();
  }

  update(view: SidePanelView): void {
    this.lastView = view;
    this.onRetry = view.onRetry;
    this.developerToolsEnabled = view.cockpitState?.settings.developerToolsEnabled === true;
    this.syncMessages(view);
    this.syncCockpit(view);
    this.syncTopbar(view);
    const job = view.selectedJob;
    if (job) {
      if (!this.detailOpen) {
        this.detailOpen = true;
        this.detail.hidden = false;
        this.shell.dataset.sideView = "detail";
        this.body.scrollTop = 0;
      }
      this.cockpitSlot.hidden = true;
      this.settingsBtn.hidden = true;
      this.syncDetail(job, view);
      this.setTab(this.currentTab);
      return;
    }
    if (this.detailOpen) {
      this.detailOpen = false;
      this.detail.hidden = true;
      this.shell.dataset.sideView = "overview";
      this.body.scrollTop = 0;
      this.detailJobId = "";
      this.detailTab = null;
      this.detailPanelKey = "";
      this.detail.replaceChildren();
    }
    this.applyCockpitVisibility();
    this.setTab(this.currentTab);
  }

  /* ---------------------------- top bar ---------------------------- */

  private syncTopbar(view: SidePanelView): void {
    this.sessionSelectHandler = view.onSelectConversation;
    const state = view.cockpitState;
    const conversationId = state?.session.conversationId?.trim() || "";
    const unbound = state?.session.unbound === true || !conversationId;
    this.sessionSwitcher.update({
      title: state?.session.title?.trim() || t("app.session"),
      activeConversationId: view.activeConversationId ?? "",
      recentSessions: state?.session.recentSessions ?? [],
      currentProjectRoot:
        state?.projectRoot ?? view.projectRoot ?? view.activeProject.projectRoot ?? null,
      unbound: state?.session.unbound === true,
    });
    const canToggle =
      !unbound &&
      !this.detailOpen &&
      typeof this.cockpitAdapter?.setSessionOrchestrationMode === "function";
    this.sessionModeBtn.hidden = !canToggle;
    if (canToggle) {
      const enabled = state?.session.orchestrationEnabled === true;
      this.sessionModeBtn.classList.toggle("is-active", enabled);
      this.sessionModeBtn.setAttribute("aria-checked", String(enabled));
      this.sessionModeBtn.disabled = this.sessionModeBusy;
      const label = enabled ? t("session.mode.active") : t("session.mode.standby");
      if (this.sessionModeBtn.textContent !== label) {
        this.sessionModeBtn.textContent = label;
      }
      const tip = enabled
        ? t("session.mode.activeHint")
        : t("session.mode.standbyHint");
      this.sessionModeBtn.title = tip;
      this.sessionModeBtn.setAttribute("aria-label", tip);
    }
  }

  private async toggleSessionMode(): Promise<void> {
    const adapter = this.cockpitAdapter;
    const state = this.lastView?.cockpitState;
    const conversationId = state?.session.conversationId?.trim() || "";
    if (
      this.sessionModeBusy ||
      !conversationId ||
      state?.session.unbound === true ||
      typeof adapter?.setSessionOrchestrationMode !== "function"
    ) {
      return;
    }
    const nextEnabled = state?.session.orchestrationEnabled !== true;
    this.sessionModeBusy = true;
    this.sessionModeBtn.disabled = true;
    this.sessionModeBtn.classList.toggle("is-active", nextEnabled);
    this.sessionModeBtn.setAttribute("aria-checked", String(nextEnabled));
    this.sessionModeBtn.textContent = nextEnabled
      ? t("session.mode.active")
      : t("session.mode.standby");
    try {
      await adapter.setSessionOrchestrationMode(conversationId, nextEnabled);
    } catch {
      // Refresh will restore authoritative state if the call fails.
    } finally {
      this.sessionModeBusy = false;
      this.sessionModeBtn.disabled = false;
      if (this.lastView) this.syncTopbar(this.lastView);
    }
  }

  private syncMessages(view: SidePanelView): void {
    const retry = view.toolError && view.onRetry
      ? ` <button class="canvas-retry" type="button" data-side-retry>${escapeHtml(t("common.retry"))}</button>`
      : "";
    const html = view.toolError
      ? `<div class="canvas-banner danger" role="alert">${escapeHtml(view.toolError)}${retry}</div>`
      : view.notice
        ? `<div class="canvas-banner ${view.noticeKind}" role="status">${escapeHtml(view.notice)}</div>`
        : "";
    if (this.messages.innerHTML !== html) this.messages.innerHTML = html;
  }

  /* ---------------------------- detail ----------------------------- */

  private syncDetail(job: Job, view: SidePanelView): void {
    if (this.detailJobId !== job.id) {
      this.detailJobId = job.id;
      this.detailTab = view.selectedTab;
      this.detail.innerHTML = detailShellMarkup(job, view);
      mountOrbs(this.detail);
      this.detailPanelKey = "";
      this.renderDetailPanel(job, view.selectedTab);
      return;
    }

    const title = this.detail.querySelector<HTMLElement>("[data-detail-title]");
    if (title) {
      const value = jobTitle(job);
      if (title.textContent !== value) title.textContent = value;
    }
    const meta = this.detail.querySelector<HTMLElement>("[data-detail-meta]");
    if (meta) {
      const value = detailMeta(job);
      if (meta.textContent !== value) meta.textContent = value;
    }
    const status = this.detail.querySelector<HTMLElement>("[data-detail-status]");
    if (status) {
      const value = sideStatusLabel(job);
      if (status.textContent !== value) status.textContent = value;
      const className = `detail-state state-${statusKind(job.status)}${
        job.loopHealth === "tripped" ? " is-tripped" : job.loopHealth === "warning" ? " is-warning" : ""
      }`;
      if (status.className !== className) status.className = className;
    }

    const count = this.detail.querySelector<HTMLElement>("[data-detail-file-count]");
    if (count) {
      const files = fileCount(job);
      const value = files ? ` (${files})` : "";
      if (count.textContent !== value) count.textContent = value;
    }

    const actions = this.detail.querySelector<HTMLElement>("[data-detail-actions]");
    if (actions) {
      const html = actionsMarkup(job, view);
      if (actions.innerHTML !== html) actions.innerHTML = html;
    }

    const orb = this.detail.querySelector<HTMLCanvasElement>("canvas[data-orb]");
    if (orb) {
      updateOrb(orb, { orbState: job.orbState, vendor: job.vendor, modelProvider: job.modelProvider });
    }

    const tabChanged = this.detailTab !== view.selectedTab;
    this.detailTab = view.selectedTab;
    for (const tab of this.detail.querySelectorAll<HTMLButtonElement>("[data-inspector-tab]")) {
      const active = tab.dataset.inspectorTab === view.selectedTab;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", String(active));
    }

    const panelKey = `${job.id}:${view.selectedTab}`;
    if (tabChanged || this.detailPanelKey !== panelKey) {
      this.renderDetailPanel(job, view.selectedTab);
      return;
    }
    if (view.selectedTab === "overview") this.patchOverview(job);
    if (view.selectedTab === "files") this.patchFiles(job);
    if (view.selectedTab === "logs") this.patchLogs(job);
  }

  private renderDetailPanel(job: Job, tab: InspectorTab): void {
    const panel = this.detail.querySelector<HTMLElement>("[data-inspector-panel]");
    if (!panel) return;
    panel.innerHTML =
      tab === "files" ? filesMarkup(job) : tab === "logs" ? logsMarkup(job) : overviewPanelMarkup(job);
    this.detailPanelKey = `${job.id}:${tab}`;
    this.checksKey = tab === "overview" ? checksSignature(job) : "";
    this.summaryKey = tab === "overview" ? job.summary : null;
    this.filesKey = tab === "files" ? filesSignature(job) : "";
    this.logValue = tab === "logs" ? logText(job) : "";
  }

  private patchOverview(job: Job): void {
    const values = telemetryValues(job);
    for (const [key, value] of Object.entries(values)) {
      const element = this.detail.querySelector<HTMLElement>(`[data-detail-tel="${key}"]`);
      if (element && element.textContent !== value) element.textContent = value;
    }
    const callout = this.detail.querySelector<HTMLElement>("[data-detail-callout]");
    if (callout) {
      const active = job.loopHealth !== "ok";
      callout.hidden = !active;
      callout.className = `detail-callout${job.loopHealth === "tripped" ? " is-tripped" : ""}`;
      if (active) {
        const title = callout.querySelector<HTMLElement>("[data-detail-callout-title]");
        if (title) {
      title.textContent =
        job.loopHealth === "tripped" ? t("labels.loopTripped") : t("labels.loopWarning");
    }
        const reason = callout.querySelector<HTMLElement>("[data-detail-callout-reason]");
        if (reason) reason.textContent = cleanLoopReason(job);
      }
    }
    const checksKey = checksSignature(job);
    if (checksKey !== this.checksKey) {
      this.checksKey = checksKey;
      const checks = this.detail.querySelector<HTMLElement>("[data-detail-checks]");
      if (checks) checks.innerHTML = checksMarkup(job);
    }
    if (job.summary !== this.summaryKey) {
      this.summaryKey = job.summary;
      const summary = this.detail.querySelector<HTMLElement>("[data-detail-summary]");
      if (summary) summary.innerHTML = renderMarkdownLite(summaryPreview(job));
    }
  }

  private patchFiles(job: Job): void {
    const signature = filesSignature(job);
    if (signature === this.filesKey) return;
    this.filesKey = signature;
    const panel = this.detail.querySelector<HTMLElement>("[data-inspector-panel]");
    if (panel) panel.innerHTML = filesMarkup(job);
  }

  private patchLogs(job: Job): void {
    const value = logText(job);
    if (value === this.logValue) return;
    this.logValue = value;
    const pre = this.detail.querySelector<HTMLElement>("[data-log-tail]");
    if (!pre) return;
    const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 32;
    pre.textContent = value;
    if (nearBottom) pre.scrollTop = pre.scrollHeight;
  }
}
