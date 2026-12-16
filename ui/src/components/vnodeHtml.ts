/**
 * Preact component foundation for Brawn UI.
 *
 * Exposes Preact's core primitives plus a typed `mountComponent` helper for
 * live Preact DOM islands.
 */

import { Fragment, h, render, type ComponentChild } from "preact";

export { Fragment, h, render };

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
