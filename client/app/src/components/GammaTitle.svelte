<script lang="ts">
  /**
   * GammaTitle.svelte
   *
   * Animated "GAMMA" wordmark with the brand glitch / chromatic-aberration
   * effect (ported from design/prototypes/title.html).
   *
   * 2026 refresh: Bebas Neue is self-hosted (global.css) instead of a runtime
   * Google Fonts import; the base glyphs use a soft brand gradient; the glitch
   * layers blend with `screen` on dark and `multiply` on light (they were
   * reversed, which made the glitch invisible in both themes).
   */
  export let subtitle = "Party Game Platform";
  export let size: "sm" | "md" | "lg" = "lg";
</script>

<div class="wordmark-wrap wordmark-{size}">
  <div class="wordmark-glow" aria-hidden="true"></div>
  <div class="wordmark">
    <span class="layer mg" aria-hidden="true">GAMMA</span>
    <span class="layer tl" aria-hidden="true">GAMMA</span>
    <span class="base">GAMMA</span>
  </div>
</div>
{#if subtitle}
  <div class="wm-label">{subtitle}</div>
{/if}

<style>
  .wordmark-wrap {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: visible;
    padding: 0 0.1em;
  }

  .wordmark-glow {
    position: absolute;
    inset: -30% -20%;
    background: radial-gradient(ellipse at center, rgba(124, 92, 255, 0.28) 0%, transparent 65%);
    filter: blur(8px);
    pointer-events: none;
    animation: glowPulse 5s ease-in-out infinite;
  }

  @keyframes glowPulse {
    0%, 100% { opacity: 0.65; }
    50% { opacity: 1; }
  }

  .wordmark {
    position: relative;
    font-family: "Bebas Neue", "Plus Jakarta Sans Variable", sans-serif;
    letter-spacing: 0.1em;
    line-height: 0.95;
    user-select: none;
    white-space: nowrap;
    z-index: 1;
  }

  .wordmark-lg .wordmark { font-size: clamp(84px, 26vw, 128px); }
  .wordmark-md .wordmark { font-size: clamp(64px, 19vw, 84px); }
  .wordmark-sm .wordmark { font-size: 48px; }
  @media (max-height: 700px) {
    .wordmark-lg .wordmark { font-size: clamp(56px, min(26vw, 14vh), 128px); }
    .wordmark-md .wordmark { font-size: clamp(48px, min(19vw, 11vh), 84px); }
    .wordmark-sm .wordmark { font-size: 40px; }
  }

  .wordmark .layer {
    display: block;
    position: absolute;
    top: 0;
    left: 0;
    white-space: nowrap;
  }

  .wordmark .base {
    position: relative;
    z-index: 3;
    background-image: linear-gradient(180deg, #ffffff 0%, #d9cfff 55%, #a58cff 100%);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    filter: drop-shadow(0 6px 24px rgba(124, 92, 255, 0.35));
  }

  .wordmark .mg {
    color: #e45cc0;
    z-index: 2;
    mix-blend-mode: screen;
    animation: wmMg 3.8s steps(1) infinite;
  }

  .wordmark .tl {
    color: #3cc8b8;
    z-index: 2;
    mix-blend-mode: screen;
    animation: wmTl 3.8s steps(1) infinite;
  }

  :global(.light) .wordmark .mg,
  :global(.light) .wordmark .tl {
    mix-blend-mode: multiply;
  }

  :global(.light) .wordmark .base {
    background-image: linear-gradient(180deg, #2a1f66 0%, #4a2bb8 55%, #7c5cff 100%);
    filter: drop-shadow(0 6px 20px rgba(106, 69, 245, 0.18));
  }

  :global(.light) .wm-label {
    color: #5f5a78;
  }

  :global(.light) .wordmark-glow {
    background: radial-gradient(ellipse at center, rgba(124, 92, 255, 0.16) 0%, transparent 65%);
  }

  @keyframes wmMg {
    0%, 84%  { opacity: 0; clip-path: inset(100% 0 0 0); transform: translate(0); }
    85%      { opacity: 0.9; clip-path: inset(12% 0 52% 0); transform: translate(-7px, 0); }
    86%      { opacity: 0; }
    90%      { opacity: 0.9; clip-path: inset(58% 0 8% 0); transform: translate(-5px, 1px); }
    91%      { opacity: 0; }
    95%      { opacity: 0.9; clip-path: inset(32% 0 38% 0); transform: translate(-4px, 0); }
    96%      { opacity: 0; }
    100%     { opacity: 0; }
  }

  @keyframes wmTl {
    0%, 84%  { opacity: 0; clip-path: inset(100% 0 0 0); transform: translate(0); }
    85%      { opacity: 0.9; clip-path: inset(52% 0 12% 0); transform: translate(7px, 0); }
    86%      { opacity: 0; }
    90%      { opacity: 0.9; clip-path: inset(8% 0 58% 0); transform: translate(5px, -1px); }
    91%      { opacity: 0; }
    95%      { opacity: 0.9; clip-path: inset(38% 0 32% 0); transform: translate(4px, 0); }
    96%      { opacity: 0; }
    100%     { opacity: 0; }
  }

  .wm-label {
    font-family: "Plus Jakarta Sans Variable", system-ui, sans-serif;
    font-weight: 700;
    letter-spacing: 0.32em;
    text-transform: uppercase;
    font-size: 11px;
    color: #a49fbf;
    margin-top: 0.35rem;
    text-align: center;
  }

  @media (prefers-reduced-motion: reduce) {
    .wordmark .mg,
    .wordmark .tl,
    .wordmark-glow {
      animation: none;
    }
  }
</style>
