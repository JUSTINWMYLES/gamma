/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import { portal } from "./portal";

describe("portal", () => {
  it("moves the node to <body> and removes it on destroy", () => {
    const parent = document.createElement("div");
    const node = document.createElement("div");
    parent.appendChild(node);
    document.body.appendChild(parent);

    const action = portal(node);
    expect(node.parentElement).toBe(document.body);
    expect(parent.contains(node)).toBe(false);

    action.destroy();
    expect(document.body.contains(node)).toBe(false);
    parent.remove();
  });
});
