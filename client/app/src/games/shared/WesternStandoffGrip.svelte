<script lang="ts">
  /**
   * WesternStandoffGrip.svelte — the one Western Standoff grip, drawn.
   *
   * Left: side view — phone held up in front of you, screen facing you, like
   * aiming down a sight. The server reads which way the phone's BACK points,
   * so this is the pose to calibrate in and to fire in (portrait or sideways
   * both work; flat at the hip does not).
   * Right: top view — back-to-back with your rival, then turn all the way
   * around. The "you" figure turns on a loop (static under reduced motion).
   */
  export let compact = false;
</script>

<figure class="grip" class:compact data-testid="standoff-grip" aria-label="Hold your phone up in front of you with the screen facing you. Stand back-to-back with your rival, then turn all the way around to face them.">
  <svg viewBox="0 0 320 128" aria-hidden="true" focusable="false">
    <!-- 1 · side view -->
    <g class="side">
      <path d="M8 121 H150" class="ground" />
      <!-- legs + body -->
      <path d="M36 88 L29 119 M40 88 L48 119" class="limb" />
      <path d="M38 47 V90" class="torso" />
      <!-- arm out to the phone -->
      <path d="M40 56 L90 54" class="arm" />
      <circle cx="91" cy="54" r="3.6" class="skin" />
      <!-- head + hat -->
      <circle cx="38" cy="35" r="10.5" class="skin" />
      <circle cx="43.5" cy="33.5" r="1.4" class="eye" />
      <ellipse cx="37" cy="25" rx="15.5" ry="3" class="hat" />
      <path d="M29 25 Q29 13 37 13 Q45 13 45 25 Z" class="hat" />
      <!-- line of sight to the screen -->
      <path d="M46 34 L91 39" class="sight" />
      <!-- the phone, upright, screen toward the player -->
      <rect x="92" y="29" width="9" height="46" rx="2.6" class="phone" />
      <rect x="92" y="32" width="2.6" height="40" rx="1" class="screen" />
      <!-- where it aims: out of the phone's back -->
      <path d="M106 52 H140" class="aim" />
      <path d="M134 46.5 L141.5 52 L134 57.5" class="aim" />
    </g>

    <!-- 2 · top view: back-to-back, then turn -->
    <g transform="translate(240 64)">
      <path d="M-78 0 H78" class="ground faint" />
      <!-- rival, facing left (away) -->
      <g transform="translate(-24 0)">
        <circle r="13" class="hat-top rival" />
        <circle r="7" class="crown" />
        <path d="M-15 -5 L-24 0 L-15 5 Z" class="nose" />
      </g>
      <!-- you: start facing right (away), turn to face the rival -->
      <g transform="translate(24 0)">
        <path d="M-2 -24 A24 24 0 0 1 22 0" class="turn" />
        <path d="M17 -4 L22 1 L26 -5" class="turn" />
        <g class="you">
          <circle r="13" class="hat-top" />
          <circle r="7" class="crown" />
          <rect x="15" y="-6" width="5" height="12" rx="1.4" class="phone" />
          <path d="M15 -5 L15 5" class="screen-line" />
        </g>
      </g>
    </g>
  </svg>
  <figcaption>
    <span><b>1</b> Phone up, screen facing you</span>
    <span><b>2</b> Back-to-back, then turn around</span>
  </figcaption>
</figure>

<style>
  .grip {
    margin: 0;
    width: 100%;
    border-radius: 1.25rem;
    padding: 0.65rem 0.75rem 0.6rem;
    background: rgba(12, 6, 2, 0.55);
    border: 1px solid rgba(251, 191, 36, 0.28);
  }
  svg { display: block; width: 100%; height: auto; max-height: 8.5rem; overflow: visible; }
  .compact svg { max-height: 5.5rem; }
  figcaption {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.5rem;
    margin-top: 0.35rem;
    font-size: 0.8rem;
    line-height: 1.2;
    font-weight: 700;
    color: #fef3c7;
    text-align: center;
  }
  figcaption b {
    display: inline-grid;
    place-items: center;
    width: 1.2rem;
    height: 1.2rem;
    margin-right: 0.25rem;
    border-radius: 999px;
    background: var(--game-accent, #f59e0b);
    color: #1c1305;
    font-size: 0.72rem;
  }
  .compact figcaption { display: none; }

  .ground { stroke: rgba(253, 230, 138, 0.35); stroke-width: 2; stroke-linecap: round; fill: none; }
  .ground.faint { stroke-dasharray: 3 6; stroke: rgba(253, 230, 138, 0.22); }
  .limb, .torso, .arm { fill: none; stroke-linecap: round; }
  .limb { stroke: #3b4a6b; stroke-width: 6; }
  .torso { stroke: #2563eb; stroke-width: 12; }
  .arm { stroke: #2563eb; stroke-width: 6; }
  .skin { fill: #f1c27d; }
  .eye { fill: #1a0b03; }
  .hat { fill: #8b5a2b; }
  .sight { stroke: rgba(60, 242, 220, 0.75); stroke-width: 1.6; stroke-dasharray: 3 3; fill: none; }
  .phone { fill: #111827; stroke: #cbd5e1; stroke-width: 1.2; }
  .screen { fill: #3cf2dc; }
  .screen-line { stroke: #3cf2dc; stroke-width: 2.2; stroke-linecap: round; }
  .aim { stroke: #ffd84d; stroke-width: 3; stroke-linecap: round; stroke-linejoin: round; fill: none; }
  .hat-top { fill: #8b5a2b; stroke: #3b2410; stroke-width: 1.5; }
  .hat-top.rival { fill: #6b4423; }
  .crown { fill: #a8733f; }
  .nose { fill: #fde68a; }
  .turn { stroke: #ffd84d; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; fill: none; stroke-dasharray: 4 3; }

  /* The turn: face away, spin round, face the rival, spin back. */
  .you { animation: ws-grip-turn 3.6s cubic-bezier(0.5, 0, 0.3, 1) infinite; }
  @keyframes ws-grip-turn {
    0%, 30% { transform: rotate(0deg); }
    45%, 80% { transform: rotate(180deg); }
    95%, 100% { transform: rotate(360deg); }
  }
  @media (prefers-reduced-motion: reduce) {
    .you { animation: none; }
  }
</style>
