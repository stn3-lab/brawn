/**
 * Preact component foundation for Brawn UI.
 *
 * Provides a zero-extra-dependency VNode-to-HTML static serializer (with
 * automatic HTML escaping) for views that still paint string templates, plus a
 * typed `mountComponent` helper for live Preact DOM islands.
 */

import {
  Fragment,
  h,
  render,
  type ComponentChild,
  type ComponentChildren,
  type ComponentConstructor,
  type FunctionComponent,
  type VNode,
} from "preact";
import { escapeHtml } from "../format";

export { Fragment, h, render };

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function isVNode(value: unknown): value is VNode<Record<string, unknown>> {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    "props" in value
  );
}

function toKebabCase(name: string): string {
  if (name.startsWith("--")) return name;
  return name.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`);
}

function serializeStyle(style: unknown): string {
  if (typeof style === "string") return style;
  if (!style || typeof style !== "object") return "";
  const declarations: string[] = [];
  for (const [key, value] of Object.entries(style as Record<string, unknown>)) {
    if (value === null || value === undefined || value === false) continue;
    declarations.push(`${toKebabCase(key)}:${String(value)}`);
  }
  return declarations.join(";");
}

function serializeAttributes(props: Record<string, unknown>): string {
  let out = "";
  for (const [rawKey, value] of Object.entries(props)) {
    if (
      rawKey === "children" ||
      rawKey === "key" ||
      rawKey === "ref" ||
      rawKey === "dangerouslySetInnerHTML" ||
      value === null ||
      value === undefined ||
      typeof value === "function" ||
      /^on[A-Z]/.test(rawKey)
    ) {
      continue;
    }

    const name =
      rawKey === "className" ? "class" : rawKey === "htmlFor" ? "for" : rawKey;

    if (name === "style") {
      const css = serializeStyle(value);
      if (css) out += ` style="${escapeHtml(css)}"`;
      continue;
    }

    if (typeof value === "boolean") {
      if (name.startsWith("aria-")) {
        out += ` ${name}="${value ? "true" : "false"}"`;
      } else if (value) {
        out += ` ${name}`;
      }
      continue;
    }

    out += ` ${name}="${escapeHtml(String(value))}"`;
  }
  return out;
}

/**
 * Render any Preact VNode tree into an HTML string with automatic attribute
 * and text-node escaping.
 */
export function renderVNodeToHtml(node: ComponentChildren): string {
  if (node === null || node === undefined || typeof node === "boolean") {
    return "";
  }
  if (typeof node === "string") {
    return escapeHtml(node);
  }
  if (typeof node === "number" || typeof node === "bigint") {
    return String(node);
  }
  if (Array.isArray(node)) {
    let out = "";
    for (const child of node) out += renderVNodeToHtml(child);
    return out;
  }
  if (!isVNode(node)) {
    return "";
  }

  const { type, props } = node;
  if (type === Fragment) {
    return renderVNodeToHtml(props?.children as ComponentChildren);
  }
  if (typeof type === "function") {
    const isClass = Boolean(
      (type as ComponentConstructor<Record<string, unknown>>).prototype?.render,
    );
    const rendered = isClass
      ? new (type as ComponentConstructor<Record<string, unknown>>)(props).render(
          props,
          {},
        )
      : (type as FunctionComponent<Record<string, unknown>>)(props);
    return renderVNodeToHtml(rendered);
  }
  if (typeof type !== "string") {
    return "";
  }

  const attrs = props ? serializeAttributes(props) : "";
  if (VOID_ELEMENTS.has(type)) {
    return `<${type}${attrs}>`;
  }

  const rawHtml = (
    props?.dangerouslySetInnerHTML as { __html?: unknown } | undefined
  )?.__html;
  const inner =
    typeof rawHtml === "string"
      ? rawHtml
      : renderVNodeToHtml(props?.children as ComponentChildren);
  return `<${type}${attrs}>${inner}</${type}>`;
}

/**
 * Return true when `container` belongs to a live DOM implementation (browser
 * or `happy-dom`) that Preact's `render()` can reconcile directly, as opposed
 * to a string-only test shim such as `miniDom`.
 */
export function canMountDom(container: unknown): boolean {
  if (!container || typeof container !== "object") return false;
  const el = container as {
    appendChild?: unknown;
    ownerDocument?: { createTextNode?: unknown; createElement?: unknown } | null;
  };
  if (typeof el.appendChild !== "function") return false;
  const doc =
    el.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  return (
    typeof doc?.createTextNode === "function" &&
    typeof doc?.createElement === "function"
  );
}

/**
 * Mount a Preact VNode into a live DOM container and return an unmount hook.
 */
export function mountComponent(
  vnode: ComponentChild,
  container: HTMLElement,
): () => void {
  render(vnode, container);
  return () => render(null, container);
}
