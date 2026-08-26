/**
 * Documents WHY the Colyseus + Svelte 4 state pattern is reactive, so the
 * "lobby doesn't advance" symptom is NOT misattributed to Svelte reactivity.
 *
 * Colyseus decodes every server patch into the SAME state instance and passes
 * that instance to `onStateChange` each time (colyseus.js Room.js:
 * `this.onStateChange.invoke(this.serializer.getState())`). App.svelte's
 * `handleRoomState(s, p)` does an in-component `state = s` from that callback,
 * so `state` is reassigned to the SAME reference on every patch.
 *
 * One might expect Svelte's `$$invalidate` to short-circuit a same-reference
 * reassignment. It does NOT for objects: Svelte 4's `safe_not_equal`
 * (svelte/src/runtime/internal/utils.js) is
 *   a != a ? b == b : a !== b || (a && typeof a === 'object') || typeof a === 'function'
 * The `typeof a === 'object'` clause makes ANY object reassignment (even
 * `state = s` with s === state) return true, so `$$invalidate` always marks
 * the variable dirty and every `$: derived = state.<field>` re-runs.
 *
 * Conclusion: the Colyseus "same mutated instance" pattern is fully reactive
 * under Svelte 4. If a state-driven screen stops updating, the cause is
 * upstream of reactivity — the server state patch is not arriving at the
 * client (onStateChange is not firing), NOT a Svelte reactivity skip.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect } from "vitest";
import { safe_not_equal } from "svelte/internal";

describe("Svelte 4 safe_not_equal (Colyseus same-instance state reactivity)", () => {
  it("returns false for equal primitives (same value, no invalidation)", () => {
    expect(safe_not_equal(1, 1)).toBe(false);
    expect(safe_not_equal("a", "a")).toBe(false);
    expect(safe_not_equal(null, null)).toBe(false);
    expect(safe_not_equal(undefined, undefined)).toBe(false);
  });

  it("returns true for an object even when it is the SAME reference", () => {
    // This is the Colyseus case: state = s where s === state. The object branch
    // of safe_not_equal fires, so $$invalidate marks state dirty and reactive
    // statements re-run. Same-reference reassignment DOES trigger reactivity.
    const state: { setupStep: number } = { setupStep: 1 };
    expect(safe_not_equal(state, state)).toBe(true);
  });

  it("returns true across two different object references with equal contents", () => {
    expect(safe_not_equal({ setupStep: 1 }, { setupStep: 1 })).toBe(true);
  });

  it("returns true for functions (same as objects, always invalidate)", () => {
    const fn = () => 0;
    expect(safe_not_equal(fn, fn)).toBe(true);
  });

  it("documented conclusion: Colyseus same-instance reassignment always re-runs", () => {
    // Mirror of App.svelte handleRoomState: Colyseus mutates the same instance
    // in place, then onStateChange passes that same instance back. Each call
    // would be `state = s` with s === state, yet safe_not_equal returns true —
    // so every $: derived = state.<field> re-runs. Reactivity is NOT the bug.
    const state: { setupStep: number } = { setupStep: 1 };
    const patches: number[] = [1, 2, 3];
    for (const step of patches) {
      state.setupStep = step; // in-place mutation, same reference
      expect(safe_not_equal(state, state)).toBe(true); // would invalidate
    }
  });
});