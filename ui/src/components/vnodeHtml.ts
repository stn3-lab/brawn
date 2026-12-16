/**
 * Preact component foundation for Brawn UI.
 *
 * Exposes Preact's core primitives, a typed `mountComponent` helper for live
 * Preact DOM islands, and a tiny `renderToHtml` serializer for pure-Node
 * compatibility wrappers (such as `pendingCapsuleMarkup`).
 */

import {
  Fragment,
  h,
  render,
  type ComponentChild,
  type ComponentChildren,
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
 * Serialize a pure Preact VNode tree into an escaped HTML string without
 * requiring a DOM environment.
 */
export function renderToHtml(node: ComponentChildren): string {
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
    for (const child of node) out += renderToHtml(child);
    return out;
  }
  if (!isVNode(node)) {
    return "";
  }

  const { type, props } = node;
  if (type === Fragment) {
    return renderToHtml(props?.children as ComponentChildren);
  }
  if (typeof type === "function") {
    const rendered = (type as FunctionComponent<Record<string, unknown>>)(props);
    return renderToHtml(rendered);
  }
  if (typeof type !== "string") {
    return "";
  }

  const attrs = props ? serializeAttributes(props) : "";
  if (VOID_ELEMENTS.has(type)) {
    return `<${type}${attrs}>`;
  }

  const inner = renderToHtml(props?.children as ComponentChildren);
  return `<${type}${attrs}>${inner}</${type}>`;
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
