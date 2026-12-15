/**
 * Tiny dependency-free i18n for the side panel.
 *
 * The persisted setting is `auto | zh | en`. In `auto` mode the host locale
 * wins, then the browser language, then Chinese (the product's primary locale).
 * Switching language only mutates this module and notifies listeners, so the
 * whole panel can repaint live without a remount or network round-trip.
 */

export type UiLanguage = "auto" | "zh" | "en";
export type ResolvedLanguage = "zh" | "en";

type Vars = Record<string, string | number | null | undefined>;

import { EN } from "./en";
import { ZH } from "./zh";

export { EN, ZH };

const DICTIONARIES: Record<ResolvedLanguage, Record<string, string>> = { zh: ZH, en: EN };

const CONTEXT_BUCKET_KEYS = new Set([
  "messages",
  "system_prompt",
  "system_tools",
  "mcp_tools",
  "skills",
  "rules_memory",
  "memory_files",
  "host_context",
]);

/**
 * Stable context-breakdown labels. Known backend keys always translate with
 * the active language; unknown keys fall back to the backend label so future
 * buckets never render a raw `context.bucket.*` key.
 */
export function contextBucketLabel(bucket: { key: string; label?: string }): string {
  if (CONTEXT_BUCKET_KEYS.has(bucket.key)) return t(`context.bucket.${bucket.key}`);
  return bucket.label?.trim() || bucket.key;
}

/** Map raw native-open `launch_target` tokens into user-facing app names. */
export function formatNativeLaunchTarget(
  launchTarget: string | null | undefined,
  fallback = "",
): string {
  const raw = typeof launchTarget === "string" ? launchTarget.trim() : "";
  switch (raw.toLowerCase()) {
    case "deepseek_harness_app":
      return t("native.target.deepseekHarness");
    case "terminal":
      return t("native.target.terminal");
    case "iterm2":
      return t("native.target.iterm2");
    default:
      return raw || fallback;
  }
}

function normalizeLanguage(value: unknown): UiLanguage {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "zh" || raw === "zh-cn" || raw === "zh-hans" || raw === "chinese") return "zh";
  if (raw === "en" || raw === "en-us" || raw === "en-gb" || raw === "english") return "en";
  return "auto";
}

function isChineseLocale(locale: string | null | undefined): boolean {
  return typeof locale === "string" && /^zh\b|^zh[-_]/i.test(locale.trim());
}

export function resolveLanguage(
  setting: unknown,
  hostLocale?: string | null,
  navigatorLanguage?: string | null,
): ResolvedLanguage {
  const normalized = normalizeLanguage(setting);
  if (normalized === "zh" || normalized === "en") return normalized;
  const locale = hostLocale || navigatorLanguage || "";
  return isChineseLocale(locale) ? "zh" : "en";
}

function interpolate(template: string, vars?: Vars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    const value = vars[key];
    // `null` / `undefined` intentionally leave the placeholder visible only for
    // diagnostics; normal callers always pass strings or numbers.
    return value === null || value === undefined ? match : String(value);
  });
}

export function formatCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  const rounded = Math.round(value);
  return rounded.toLocaleString("en-US");
}

export class I18n {
  private language: ResolvedLanguage = "zh";
  private setting: UiLanguage = "auto";
  private hostLocale: string | null = null;
  private readonly listeners = new Set<(language: ResolvedLanguage) => void>();

  getLanguage(): ResolvedLanguage {
    return this.language;
  }

  getSetting(): UiLanguage {
    return this.setting;
  }

  setHostLocale(locale: string | null | undefined): void {
    this.hostLocale = typeof locale === "string" && locale.trim() ? locale.trim() : null;
    this.apply(this.setting);
  }

  setLanguage(setting: unknown): ResolvedLanguage {
    this.apply(normalizeLanguage(setting));
    return this.language;
  }

  private apply(setting: UiLanguage): void {
    this.setting = setting;
    const navigatorLanguage =
      typeof navigator !== "undefined" && typeof navigator.language === "string" ? navigator.language : null;
    const next = resolveLanguage(setting, this.hostLocale, navigatorLanguage);
    if (next === this.language) return;
    this.language = next;
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch {
        /* one broken listener must never stop the rest of the panel */
      }
    }
  }

  onChange(listener: (language: ResolvedLanguage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  t(key: string, vars?: Vars): string {
    const template = DICTIONARIES[this.language][key] ?? ZH[key] ?? key;
    return interpolate(template, vars);
  }
}

export const i18n = new I18n();

export function t(key: string, vars?: Vars): string {
  return i18n.t(key, vars);
}

export function setLanguage(setting: unknown): ResolvedLanguage {
  return i18n.setLanguage(setting);
}

export function getLanguage(): ResolvedLanguage {
  return i18n.getLanguage();
}

export function languageFromSettings(settings: Record<string, unknown> | null | undefined): UiLanguage {
  return normalizeLanguage(settings?.language);
}

export function onLanguageChange(listener: (language: ResolvedLanguage) => void): () => void {
  return i18n.onChange(listener);
}

/** Read the locally persisted view (does not touch the backend settings). */
export function readStoredLanguage(): UiLanguage {
  try {
    return normalizeLanguage(globalThis.localStorage?.getItem("brawn:language"));
  } catch {
    return "auto";
  }
}

export function storeLanguage(setting: UiLanguage): void {
  try {
    globalThis.localStorage?.setItem("brawn:language", setting);
  } catch {
    /* storage can be unavailable in a sandboxed webview */
  }
}
