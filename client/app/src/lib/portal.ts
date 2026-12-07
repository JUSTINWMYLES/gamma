/**
 * `use:portal` — move an element to the end of <body> while it is mounted.
 *
 * A `position: fixed` overlay is still painted inside its ancestors'
 * stacking context: an overlay with z-index 100 inside a screen wrapper with
 * `z-index: 10` sits UNDER the app chrome (z-index 50) at the root. Moving
 * the node to <body> lets its z-index compete at the top level.
 */
export function portal(node: HTMLElement, target: HTMLElement = document.body) {
  target.appendChild(node);
  return {
    destroy() {
      node.remove();
    },
  };
}
