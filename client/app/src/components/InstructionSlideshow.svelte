<script lang="ts">
  /**
   * InstructionSlideshow.svelte
   *
   * A themed slide-based instruction presentation that replaces the old
   * flat bullet-list instructions. Features:
   *
   * - Full-screen slides with unique gradients, colors, and fonts per game
   * - Auto-advance with configurable timing
   * - Smooth crossfade transitions between slides
   * - Progress dots at the bottom
   * - Two modes: "player" (shows Got it! button) and "viewer" (shows ready counter)
   * - Placeholder structure for future voice narration
   */
  import { onMount, onDestroy, createEventDispatcher } from "svelte";
  import type { InstructionSlide } from "../../../shared/instructionSlides";
  import { getSlideDurationMs, SLIDE_TRANSITION_MS } from "../../../shared/instructionSlides";
  import IconTile from "./IconTile.svelte";
  import { isIconName } from "../lib/icons";

  /** The slides to display */
  export let slides: InstructionSlide[];

  /** "player" shows Got it! button; "viewer" shows ready counter */
  export let mode: "player" | "viewer" = "player";

  /** Whether the player has already confirmed (player mode) */
  export let isReady: boolean = false;

  /** Ready count (viewer mode) */
  export let readyCount: number = 0;

  /** Total player count (viewer mode) */
  export let totalCount: number = 0;

  /** Scale — "large" for TV, "normal" for phone */
  export let scale: "normal" | "large" = "normal";

  const dispatch = createEventDispatcher<{ confirm: void }>();

  let currentIndex = 0;
  let isTransitioning = false;
  let autoAdvanceTimer: ReturnType<typeof setTimeout> | null = null;
  let progressTimer: ReturnType<typeof setInterval> | null = null;
  // C27: the crossfade transition timeout must be tracked so onDestroy /
  // clearAutoAdvance can cancel it; otherwise a destroy-mid-crossfade leaves
  // the timeout to call scheduleAutoAdvance() on a dead component.
  let transitionTimer: ReturnType<typeof setTimeout> | null = null;
  let slideProgress = 0; // 0-1 progress through current slide

  // CLI-15 (WCAG 2.2.2): phones can pause the auto-advance, and it starts
  // paused for people who ask for reduced motion. The TV (display-only, no
  // one interacts with it) keeps advancing.
  const prefersReducedMotion =
    typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  let paused = mode === "player" && prefersReducedMotion;

  function togglePaused() {
    paused = !paused;
    if (paused) clearAutoAdvance();
    else scheduleAutoAdvance();
  }

  $: slide = slides[currentIndex] ?? slides[0];
  $: isLastSlide = currentIndex === slides.length - 1;
  $: headingSize = scale === "large" ? "text-6xl" : "text-3xl";
  $: bodySize = scale === "large" ? "text-2xl" : "text-lg";
  $: iconSize = scale === "large" ? "text-8xl" : "text-6xl";
  $: tileSize = scale === "large" ? "clamp(6rem, 17vh, 9rem)" : "5.25rem";
  $: dotSize = scale === "large" ? "w-4 h-4" : "w-2.5 h-2.5";

  function goToSlide(index: number) {
    if (index === currentIndex || isTransitioning || index < 0 || index >= slides.length) return;
    isTransitioning = true;
    slideProgress = 0;

    // Brief delay for fade-out, then switch
    if (transitionTimer) clearTimeout(transitionTimer);
    transitionTimer = setTimeout(() => {
      transitionTimer = null;
      currentIndex = index;
      isTransitioning = false;
      scheduleAutoAdvance();
    }, SLIDE_TRANSITION_MS);
  }

  function nextSlide() {
    if (currentIndex < slides.length - 1) {
      goToSlide(currentIndex + 1);
    }
  }

  function prevSlide() {
    if (currentIndex > 0) {
      goToSlide(currentIndex - 1);
    }
  }

  function scheduleAutoAdvance() {
    clearAutoAdvance();
    slideProgress = 0;

    // Don't auto-advance on the last slide, or while paused.
    if (currentIndex >= slides.length - 1 || paused) return;

    const durationMs = getSlideDurationMs(slides[currentIndex] ?? slides[0]);
    const startTime = Date.now();
    progressTimer = setInterval(() => {
      slideProgress = Math.min(1, (Date.now() - startTime) / durationMs);
    }, 50);

    autoAdvanceTimer = setTimeout(() => {
      nextSlide();
    }, durationMs);
  }

  // Stops the auto-advance only. A crossfade already under way must finish:
  // cancelling it here (as pause/play did) left isTransitioning stuck at
  // true, so the slide stayed faded out and the arrows and dots stopped
  // working until "Got it".
  function clearAutoAdvance() {
    if (autoAdvanceTimer) { clearTimeout(autoAdvanceTimer); autoAdvanceTimer = null; }
    if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
    slideProgress = 0;
  }

  function handleConfirm() {
    dispatch("confirm");
  }

  onMount(() => {
    scheduleAutoAdvance();
  });

  onDestroy(() => {
    clearAutoAdvance();
    if (transitionTimer) { clearTimeout(transitionTimer); transitionTimer = null; }
  });
</script>

<!-- The dots and the button sit in the flow under the slide rather than
     floating over it: on a landscape phone (~330 px tall) the floating
     controls covered the heading and the body text. -->
<div
  class="flex-1 min-h-0 flex flex-col items-center relative overflow-hidden transition-colors"
  style="transition-duration: {SLIDE_TRANSITION_MS}ms"
>
  <!-- Background layer with gradient -->
  <div
    class="absolute inset-0 {slide.bgClass} transition-opacity"
    class:opacity-0={isTransitioning}
    class:opacity-100={!isTransitioning}
    style="transition-duration: {SLIDE_TRANSITION_MS}ms"
  ></div>

  <!-- Content layer -->
  <div
    class="slide-content relative z-10 flex flex-1 min-h-0 flex-col items-center justify-center gap-4 px-6 py-8 w-full max-w-2xl mx-auto text-center
      transition-all"
    class:opacity-0={isTransitioning}
    class:translate-y-2={isTransitioning}
    class:opacity-100={!isTransitioning}
    class:translate-y-0={!isTransitioning}
    style="transition-duration: {SLIDE_TRANSITION_MS}ms"
  >
    <!-- Icon -->
    <div class="slide-icon {iconSize} mb-2 drop-shadow-lg">
      {#if isIconName(slide.icon)}
        <IconTile name={slide.icon} size={tileSize} />
      {:else}
        {slide.icon}
      {/if}
    </div>

    <!-- Heading -->
    <h1 class="slide-heading {headingSize} {slide.headingColor} {slide.fontClass} leading-tight drop-shadow-md">
      {slide.heading}
    </h1>

    <!-- Body -->
    <p class="slide-body {bodySize} {slide.bodyColor} max-w-lg leading-relaxed">
      {slide.body}
    </p>
  </div>

  <!-- Navigation arrows (subtle, for manual control) -->
  {#if slides.length > 1}
    <div class="absolute inset-x-0 top-1/2 -translate-y-1/2 z-20 flex justify-between px-3 pointer-events-none">
      <button
        class="pointer-events-auto w-10 h-10 rounded-full bg-black/20 backdrop-blur-sm
          flex items-center justify-center text-white/60 hover:text-app-primary hover:bg-black/40
          transition-all active:scale-90 disabled:opacity-0"
        disabled={currentIndex === 0}
        on:click={prevSlide}
        aria-label="Previous slide"
      >
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M15 19l-7-7 7-7" />
        </svg>
      </button>
      <button
        class="pointer-events-auto w-10 h-10 rounded-full bg-black/20 backdrop-blur-sm
          flex items-center justify-center text-white/60 hover:text-app-primary hover:bg-black/40
          transition-all active:scale-90 disabled:opacity-0"
        disabled={isLastSlide}
        on:click={nextSlide}
        aria-label="Next slide"
      >
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M9 5l7 7-7 7" />
        </svg>
      </button>
    </div>
  {/if}

  <!-- Bottom area: dots + button/counter -->
  <div class="slide-controls relative z-20 w-full flex-none flex flex-col items-center gap-3 px-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)]">
    <!-- Progress dots -->
    {#if slides.length > 1}
      <div class="flex items-center">
        {#each Array.from(slides.keys()) as i}
          <!-- CLI-16: 44px hit area around a small visual dot. -->
          <button
            type="button"
            class="flex h-11 w-8 items-center justify-center"
            on:click={() => goToSlide(i)}
            aria-label="Go to slide {i + 1}"
            aria-current={i === currentIndex ? "step" : undefined}
          >
            <span class="{dotSize} block rounded-full transition-all duration-300 {i === currentIndex
              ? 'bg-app-inverse scale-125'
              : i < currentIndex
                ? 'bg-white/60'
                : 'bg-white/25'}"></span>
          </button>
        {/each}
        {#if mode === "player" && !isLastSlide}
          <button
            type="button"
            class="ml-1 flex h-11 w-11 items-center justify-center rounded-full text-white/80 hover:text-white"
            on:click={togglePaused}
            aria-label={paused ? "Play slideshow" : "Pause slideshow"}
            aria-pressed={paused}
          >
            {#if paused}
              <svg viewBox="0 0 20 20" fill="currentColor" class="h-5 w-5" aria-hidden="true"><path d="M6.3 2.84A1.5 1.5 0 0 0 4 4.11v11.78a1.5 1.5 0 0 0 2.3 1.27l9.344-5.891a1.5 1.5 0 0 0 0-2.538L6.3 2.841Z"/></svg>
            {:else}
              <svg viewBox="0 0 20 20" fill="currentColor" class="h-5 w-5" aria-hidden="true"><path d="M5.75 3a.75.75 0 0 0-.75.75v12.5c0 .414.336.75.75.75h1.5a.75.75 0 0 0 .75-.75V3.75A.75.75 0 0 0 7.25 3h-1.5ZM12.75 3a.75.75 0 0 0-.75.75v12.5c0 .414.336.75.75.75h1.5a.75.75 0 0 0 .75-.75V3.75a.75.75 0 0 0-.75-.75h-1.5Z"/></svg>
            {/if}
          </button>
        {/if}
      </div>

      <!-- Auto-advance progress bar (thin line under dots, only on non-last slides) -->
      {#if !isLastSlide && !paused}
        <div class="w-32 h-0.5 bg-white/10 rounded-full overflow-hidden">
          <div
            class="h-full bg-white/40 rounded-full transition-all"
            style="width:{slideProgress * 100}%;transition-duration:50ms"
          ></div>
        </div>
      {/if}
    {/if}

    <!-- Player mode: Got it! button -->
    {#if mode === "player"}
      {#if isReady}
        <div class="w-full max-w-xs py-4 rounded-2xl text-lg font-bold
          bg-green-700/85 text-white text-center backdrop-blur-sm" role="status">
          Ready! Waiting for others…
        </div>
      {:else}
        <button
          type="button"
          class="btn btn-lg btn-block max-w-xs !bg-white !text-[#16141f] shadow-xl"
          on:click={handleConfirm}
          data-testid="got-it-btn"
        >
          Got it!
        </button>
      {/if}
    {/if}

    <!-- Viewer mode: ready counter -->
    {#if mode === "viewer"}
      <div class="flex items-center gap-4 text-white/70">
        <div class="w-6 h-6 rounded-full border-[3px] border-white/50 border-t-transparent animate-spin"></div>
        <p class="{scale === 'large' ? 'text-xl' : 'text-base'}">
          Waiting for players...
          <span class="text-app-primary font-bold">{readyCount}/{totalCount}</span>
        </p>
      </div>
    {/if}
  </div>
</div>

<style>
  /* Short screens (a phone on its side, a small TV): tighter slide. */
  @media (max-height: 500px) {
    .slide-content { gap: 0.375rem; padding-top: 0.5rem; padding-bottom: 0.25rem; }
    .slide-icon { font-size: 2.5rem; line-height: 1; margin-bottom: 0; }
    .slide-icon :global(.icon-tile) { --ts: 3.25rem !important; }
    .slide-heading { font-size: 1.5rem; }
    .slide-body { font-size: 1rem; line-height: 1.4; }
    .slide-controls { gap: 0.25rem; padding-bottom: calc(env(safe-area-inset-bottom) + 0.5rem); }
  }
</style>
