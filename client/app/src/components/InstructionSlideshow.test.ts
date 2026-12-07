/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";
import InstructionSlideshow from "./InstructionSlideshow.svelte";
import { SLIDE_TRANSITION_MS } from "../../../shared/instructionSlides";

const slide = (heading: string) => ({
  heading, body: `${heading} body`, bgClass: "bg-x", headingColor: "text-x", bodyColor: "text-x", fontClass: "font-x", icon: "*",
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
});
