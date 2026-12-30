/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";
import InstructionSlideshow from "./InstructionSlideshow.svelte";
import {
  getSlideDurationMs,
  SLIDE_DURATION_MS,
  SLIDE_TRANSITION_MS,
} from "../../../shared/instructionSlides";

const slide = (heading: string, body = `${heading} body`) => ({
  heading, body, bgClass: "bg-x", headingColor: "text-x", bodyColor: "text-x", fontClass: "font-x", icon: "*",
});

describe("InstructionSlideshow", () => {
  let target: HTMLElement;
  let component: InstructionSlideshow;

  beforeEach(() => {
    vi.useFakeTimers();
    target = document.createElement("div");
    document.body.appendChild(target);
    component = new InstructionSlideshow({ target, props: { slides: [slide("One"), slide("Two"), slide("Three")] } });
  });
  afterEach(() => {
    component.$destroy();
    target.remove();
    vi.useRealTimers();
  });

  const heading = () => target.querySelector("h1")?.textContent?.trim();
  const content = () => target.querySelector("h1")!.parentElement!;
  const button = (label: string) => target.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;

  it("pausing during a slide change still finishes it, and the arrows keep working", async () => {
    button("Next slide").click();
    await tick();
    expect(content().classList.contains("opacity-0")).toBe(true); // crossfade under way
    button("Pause slideshow").click();
    vi.advanceTimersByTime(SLIDE_TRANSITION_MS + 10);
    await tick();
    expect(heading()).toBe("Two");
    expect(content().classList.contains("opacity-0")).toBe(false);

    button("Next slide").click();
    vi.advanceTimersByTime(SLIDE_TRANSITION_MS + 10);
    await tick();
    expect(heading()).toBe("Three");
  });

  it("resuming during a slide change still finishes it", async () => {
    button("Pause slideshow").click();
    await tick();
    button("Next slide").click();
    await tick();
    button("Play slideshow").click();
    vi.advanceTimersByTime(SLIDE_TRANSITION_MS + 10);
    await tick();
    expect(heading()).toBe("Two");
    expect(content().classList.contains("opacity-0")).toBe(false);
  });

  it("computes bounded slide durations and keeps longer slides on screen longer than short slides", async () => {
    expect(SLIDE_DURATION_MS).toBe(7_500);
    expect(getSlideDurationMs(undefined)).toBe(SLIDE_DURATION_MS);

    const shortSlide = slide("Short", "Tap fast to win.");
    const mediumSlide = slide(
      "Medium",
      "Swipe across the screen to collect coins while dodging guards and reach the exit before time runs out.",
    );
    const longSlide = slide(
      "Long",
      "One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twenty-one twenty-two twenty-three twenty-four twenty-five twenty-six twenty-seven twenty-eight twenty-nine thirty thirty-one thirty-two thirty-three thirty-four thirty-five thirty-six thirty-seven thirty-eight thirty-nine forty.",
    );

    const shortDuration = getSlideDurationMs(shortSlide);
    const mediumDuration = getSlideDurationMs(mediumSlide);
    const longDuration = getSlideDurationMs(longSlide);

    expect(shortDuration).toBe(6_500);
    expect(mediumDuration).toBeGreaterThan(shortDuration);
    expect(mediumDuration).toBeLessThan(11_000);
    expect(longDuration).toBe(11_000);

    // Mount a slideshow with a short first slide and a longer second slide.
    component.$destroy();
    component = new InstructionSlideshow({
      target,
      props: { slides: [shortSlide, longSlide, slide("End")] },
    });
    // Start auto-advance explicitly (Svelte's onMount is a no-op under Vitest's node export condition).
    button("Pause slideshow").click();
    await tick();
    button("Play slideshow").click();
    await tick();

    // Short slide should still be showing just before its duration, then advance after duration + transition.
    vi.advanceTimersByTime(shortDuration - 100);
    await tick();
    expect(heading()).toBe("Short");

    vi.advanceTimersByTime(100 + SLIDE_TRANSITION_MS + 10);
    await tick();
    expect(heading()).toBe("Long");

    // Long slide must still be on screen well past the short slide's duration.
    vi.advanceTimersByTime(shortDuration + SLIDE_TRANSITION_MS);
    await tick();
    expect(heading()).toBe("Long");

    // And advances once its full bounded duration (+ transition) elapses.
    vi.advanceTimersByTime(longDuration - shortDuration + 10);
    await tick();
    expect(heading()).toBe("End");
  });
});
