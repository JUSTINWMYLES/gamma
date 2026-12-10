<script lang="ts">
  /**
   * Vehicle stock clips (see ../catalogue.ts). Same rules as EvilScenes.
   *
   *   race    3 s — a red car screams past, then a blue one; the flag waves
   *   clown   5 s — a tiny car pulls up and five clowns pile out of it
   *   rocket  4.5 s — smoke builds, the rocket shakes, lift-off
   */
  export let variant: string;
  export let fit: "cover" | "contain" = "cover";
  $: par = fit === "cover" ? "xMidYMid slice" : "xMidYMid meet";

  const CROWD = Array.from({ length: 22 }, (_, i) => ({
    x: 6 + i * 7,
    y: i % 2 ? 33 : 41,
    c: ["#ff7ad9", "#ffc94a", "#5ad1ff", "#5ee07e", "#ff9f43", "#a78bfa"][i % 6],
  }));
  const CHECKS = [0, 1, 2, 3].flatMap((r) => [0, 1, 2, 3, 4].map((c) => ({ r, c, dark: (r + c) % 2 === 0 })));
  const CLOWNS = [
    { hair: "#ff7ad9", suit: "#5ad1ff", delay: 1.0 },
    { hair: "#5ee07e", suit: "#ff9f43", delay: 1.55 },
    { hair: "#ffc94a", suit: "#a78bfa", delay: 2.1 },
    { hair: "#5ad1ff", suit: "#ef4444", delay: 2.65 },
    { hair: "#ff9f43", suit: "#5ee07e", delay: 3.2 },
  ];
  const SMOKE = [[-14, -4, 6], [14, -4, 6], [-26, -2, 5], [26, -2, 5], [0, -3, 7], [-36, 0, 4], [36, 0, 4]];
</script>

{#if variant === "race"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#7cc8ff" />
    <rect y="26" width="160" height="22" fill="#6b7280" />
    <rect y="24" width="160" height="3" fill="#4b5563" />
    <g class="r-crowd">
      {#each CROWD as p}
        <circle cx={p.x} cy={p.y} r="2.6" fill={p.c} />
      {/each}
    </g>
    <rect y="48" width="160" height="40" fill="#4b4f5d" />
    {#each Array.from({ length: 16 }, (_, i) => i) as i}
      <rect x={i * 10} y="48" width="5" height="3" fill={i % 2 ? "#ffffff" : "#ef4444"} />
    {/each}
    <path d="M0 68 H160" stroke="#f8fafc" stroke-width="1.5" stroke-dasharray="8 6" />
    <rect y="88" width="160" height="12" fill="#5fbf5a" />

    <!-- Flag marshal on the wall -->
    <g transform="translate(146 48)">
      <path d="M-2 0 V-8 M2 0 V-8" stroke="#1f2937" stroke-width="2" />
      <rect x="-3.5" y="-16" width="7" height="9" rx="2" fill="#f8fafc" class="o" />
      <circle cy="-19" r="3" fill="#ffd2a8" class="o" />
      <g transform="translate(-3 -14)">
        <g class="r-flag">
          <path d="M0 0 L-8 -12" stroke="#1f2937" stroke-width="1.2" />
          <g transform="translate(-8 -12) rotate(-30)">
            {#each CHECKS as sq}
              <rect x={-sq.c * 2.4 - 2.4} y={sq.r * 2.4 - 9.6} width="2.4" height="2.4" fill={sq.dark ? "#111827" : "#ffffff"} />
            {/each}
          </g>
        </g>
      </g>
    </g>

    <!-- `rest` is the still pose (reduced motion): the red car mid-track. -->
    {#each [{ y: 66, body: "#ef4444", cls: "r-car1", rest: 70 }, { y: 84, body: "#3b82f6", cls: "r-car2", rest: -60 }] as car}
      <g transform="translate(0 {car.y})">
        <g class={car.cls} transform="translate({car.rest} 0)">
          <path class="r-lines" d="M-30 -12 H-46 M-28 -7 H-52 M-30 -2 H-42" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round" />
          <circle class="r-puff" cx="-27" cy="-5" r="2.5" fill="#d1d5db" />
          <rect x="-25" y="-14" width="4" height="7" fill="#111827" />
          <path d="M-22 -4 L-20 -9 L-6 -10 L-2 -15 L8 -15 L12 -10 L22 -8 L24 -4 Z" fill={car.body} class="o" />
          <path d="M-1 -14 L7 -14 L10 -10 L-4 -10 Z" fill="#bfe9ff" />
          <circle cx="-10" cy="-7" r="2.6" fill="#ffffff" />
          {#each [-14, 14] as wx}
            <g transform="translate({wx} -3)">
              <g class="r-wheel">
                <circle r="4.2" fill="#111827" />
                <path d="M-3 0 H3 M0 -3 V3" stroke="#9ca3af" stroke-width="1.1" />
              </g>
            </g>
          {/each}
        </g>
      </g>
    {/each}
  </svg>

{:else if variant === "clown"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#ffd6e8" />
    <path d="M0 8 Q40 18 80 8 T160 8" stroke="#2a1f45" stroke-width="0.8" fill="none" />
    {#each Array.from({ length: 11 }, (_, i) => i) as i}
      <path d="M{i * 16 + 2} {10 + (i % 2) * 3} l4 7 l4 -7 Z" fill={["#ff7ad9", "#ffc94a", "#5ad1ff", "#5ee07e"][i % 4]} />
    {/each}
    <path d="M4 78 L30 24 L56 78 Z" fill="#ef4444" class="o" />
    <path d="M30 24 L21 78 M30 24 L39 78" stroke="#ffffff" stroke-width="5" />
    <path d="M4 78 L30 24 L56 78" fill="none" stroke="#2a1f45" stroke-width="1.2" stroke-linejoin="round" />
    <path d="M30 24 V14 L38 17 L30 20" fill="#ffc94a" stroke="#2a1f45" stroke-width="1" />
    <path d="M24 78 Q30 62 36 78 Z" fill="#7f1d1d" />
    <rect y="78" width="160" height="22" fill="#c9a27a" />
    <path d="M0 86 H160" stroke="#b58c63" stroke-width="1" />

    {#each CLOWNS as clown}
      <g transform="translate(68 80)">
        <g class="k-clown" style="animation-delay:{clown.delay}s" opacity="0">
          <path d="M-2.5 -6 V0 M2.5 -6 V0" stroke="#2a1f45" stroke-width="2" stroke-linecap="round" />
          <ellipse cx="-3.5" cy="0" rx="3" ry="1.4" fill="#ef4444" />
          <ellipse cx="3.5" cy="0" rx="3" ry="1.4" fill="#ef4444" />
          <path d="M-5 -6 L-4 -15 H4 L5 -6 Z" fill={clown.suit} class="o" />
          <circle cy="-11" r="1" fill="#ffffff" /><circle cy="-8" r="1" fill="#ffffff" />
          <circle cx="-5" cy="-21" r="3.4" fill={clown.hair} /><circle cx="5" cy="-21" r="3.4" fill={clown.hair} />
          <circle cy="-20" r="5" fill="#ffffff" class="o" />
          <circle cx="-1.8" cy="-21" r="0.8" fill="#2a1f45" /><circle cx="1.8" cy="-21" r="0.8" fill="#2a1f45" />
          <circle cy="-19" r="1.6" fill="#ef4444" />
          <path d="M-2.5 -17 Q0 -15 2.5 -17" stroke="#ef4444" stroke-width="1" fill="none" stroke-linecap="round" />
        </g>
      </g>
    {/each}

    <g transform="translate(60 82)">
      <g class="k-car">
        <g class="k-bounce">
          <path d="M-18 -4 Q-18 -12 -12 -13 L-8 -22 Q0 -26 8 -22 L12 -13 Q18 -12 18 -4 Z" fill="#facc15" class="o" />
          <path d="M-6 -20 Q0 -23 6 -20 L8 -14 H-8 Z" fill="#bfe9ff" class="o" />
          <g transform="translate(4 -13)">
            <rect class="k-door o" x="0" y="0" width="9" height="9" rx="1" fill="#f59e0b" />
          </g>
          <circle cx="-15" cy="-8" r="1.6" fill="#fff3c4" class="o" />
          <g transform="translate(-19 -10)"><circle class="k-horn o" r="2" fill="#ef4444" /></g>
        </g>
        {#each [-11, 11] as wx}
          <circle cx={wx} cy="-3" r="4" fill="#1f2937" />
          <circle cx={wx} cy="-3" r="1.6" fill="#9ca3af" />
        {/each}
      </g>
    </g>
  </svg>

{:else}
  <!-- rocket -->
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#14183d" />
    <g class="q-stars a" fill="#ffffff">
      <circle cx="14" cy="12" r="0.9" /><circle cx="40" cy="30" r="0.7" /><circle cx="118" cy="16" r="0.9" /><circle cx="146" cy="40" r="0.8" /><circle cx="98" cy="6" r="0.6" />
    </g>
    <g class="q-stars b" fill="#ffe9a8">
      <circle cx="28" cy="52" r="0.8" /><circle cx="70" cy="10" r="0.9" /><circle cx="132" cy="60" r="0.7" /><circle cx="152" cy="10" r="0.8" /><circle cx="8" cy="36" r="0.7" />
    </g>
    <circle cx="136" cy="28" r="7" fill="#e5e7eb" />
    <circle cx="134" cy="26" r="1.6" fill="#cbd5e1" /><circle cx="138.5" cy="30" r="1.1" fill="#cbd5e1" />
    <rect y="84" width="160" height="16" fill="#2b2f4a" />

    <rect x="52" y="28" width="6" height="52" fill="none" stroke="#9ca3af" stroke-width="1.5" />
    <path d="M52 28 L58 36 L52 44 L58 52 L52 60 L58 68 L52 76" stroke="#9ca3af" stroke-width="1" fill="none" />
    <path d="M58 44 H72" stroke="#9ca3af" stroke-width="2" />

    <g transform="translate(80 80)">
      <g class="q-rocket">
        <g class="q-shake">
          <g transform="translate(0 -3)">
            <g class="q-flame" opacity="0">
              <path d="M-4.5 0 Q0 20 4.5 0 Z" fill="#ff9f43" />
              <path d="M-3 0 Q0 13 3 0 Z" fill="#ffc94a" />
              <path d="M-1.5 0 Q0 7 1.5 0 Z" fill="#ffffff" />
            </g>
          </g>
          <rect x="-4" y="-7" width="8" height="4.5" fill="#6b7280" class="o" />
          <path d="M-7 -16 L-14 -3 L-7 -6 Z M7 -16 L14 -3 L7 -6 Z" fill="#ef4444" class="o" />
          <path d="M-7 -6 V-36 Q-7 -48 0 -56 Q7 -48 7 -36 V-6 Z" fill="#f8fafc" class="o" />
          <path d="M-6.4 -40 Q-5 -50 0 -56 Q5 -50 6.4 -40 Z" fill="#ef4444" class="o" />
          <circle cy="-30" r="3.2" fill="#5ad1ff" class="o" />
          <path d="M-7 -18 H7" stroke="#cbd5e1" stroke-width="1" />
        </g>
      </g>
    </g>
    <rect x="62" y="80" width="36" height="5" fill="#6b7280" class="o" />
    <g transform="translate(80 84)">
      <g class="q-smoke" opacity="0">
        {#each SMOKE as [cx, cy, r]}
          <circle {cx} {cy} {r} fill="#e5e7eb" />
        {/each}
      </g>
    </g>
  </svg>
{/if}

<style>
  svg { display: block; width: 100%; height: 100%; }
  .o { stroke: #2a1f45; stroke-width: 1.2; stroke-linejoin: round; }

  /* ── Race (3 s) ── */
  .r-crowd { animation: r-crowd 3s linear infinite; }
  @keyframes r-crowd {
    0%, 16% { transform: translateY(0); }
    20%, 28%, 36%, 58%, 66%, 74% { transform: translateY(-2px); }
    24%, 32%, 40%, 62%, 70%, 78% { transform: translateY(0); }
    100% { transform: translateY(0); }
  }
  .r-flag { animation: r-flag 0.375s ease-in-out infinite alternate; }
  @keyframes r-flag {
    from { transform: rotate(-18deg); }
    to { transform: rotate(22deg); }
  }
  .r-car1 { animation: r-car1 3s infinite; }
  @keyframes r-car1 {
    0%, 12% { transform: translateX(-60px); animation-timing-function: cubic-bezier(0.4, 0, 0.7, 1); }
    42%, 100% { transform: translateX(220px); }
  }
  .r-car2 { animation: r-car2 3s infinite; }
  @keyframes r-car2 {
    0%, 52% { transform: translateX(-60px); animation-timing-function: cubic-bezier(0.4, 0, 0.7, 1); }
    82%, 100% { transform: translateX(220px); }
  }
  .r-wheel { animation: r-wheel 0.2s linear infinite; }
  @keyframes r-wheel { to { transform: rotate(360deg); } }
  .r-lines { animation: r-lines 0.15s steps(2, jump-none) infinite; }
  @keyframes r-lines { 0% { opacity: 1; } 100% { opacity: 0.4; } }
  .r-puff { animation: r-puff 0.3s ease-out infinite; }
  @keyframes r-puff {
    from { transform: translate(0, 0) scale(0.6); opacity: 0.9; }
    to { transform: translate(-8px, -2px) scale(1.4); opacity: 0; }
  }

  /* ── Clown car (5 s) ── */
  .k-car { animation: k-car 5s infinite; }
  @keyframes k-car {
    0% { transform: translateX(-90px) scale(1, 1); animation-timing-function: ease-out; }
    14% { transform: translateX(0) scale(1, 1); }
    16% { transform: translateX(1px) scale(1.08, 0.92); }
    19%, 100% { transform: translateX(0) scale(1, 1); }
  }
  .k-bounce { animation: k-bounce 5s linear infinite; }
  @keyframes k-bounce {
    0%, 19% { transform: translateY(0); }
    20%, 31%, 42%, 53%, 64% { transform: translateY(-2.2px); }
    23%, 34%, 45%, 56%, 67% { transform: translateY(0); }
    100% { transform: translateY(0); }
  }
  .k-door { animation: k-door 5s ease-out infinite; }
  @keyframes k-door {
    0%, 17% { transform: scaleX(1); }
    20%, 90% { transform: scaleX(0.18); }
    95%, 100% { transform: scaleX(1); }
  }
  .k-horn { animation: k-horn 5s linear infinite; }
  @keyframes k-horn {
    0%, 82% { transform: scale(1); } 84%, 88% { transform: scale(0.6, 1.3); } 86%, 90%, 100% { transform: scale(1); }
  }
  .k-clown { animation: k-clown 5s linear infinite both; }
  @keyframes k-clown {
    0% { opacity: 0; transform: translate(0, -2px) scale(0.3); }
    3% { opacity: 1; transform: translate(3px, -12px) scale(1); }
    6% { opacity: 1; transform: translate(9px, 0) scale(1); }
    10% { transform: translate(19px, -4px) scale(1); }
    14% { transform: translate(29px, 0) scale(1); }
    18% { transform: translate(40px, -4px) scale(1); }
    22% { transform: translate(52px, 0) scale(1); }
    26% { transform: translate(64px, -4px) scale(1); }
    30% { opacity: 1; transform: translate(77px, 0) scale(1); }
    34% { opacity: 1; transform: translate(92px, -4px) scale(1); }
    35%, 100% { opacity: 0; transform: translate(92px, 0) scale(1); }
  }

  /* ── Rocket (4.5 s) ── */
  .q-stars { animation: q-twinkle 1.125s ease-in-out infinite alternate; }
  .q-stars.b { animation-delay: -1.125s; }
  @keyframes q-twinkle { from { opacity: 0.35; } to { opacity: 1; } }
  .q-rocket { animation: q-rocket 4.5s infinite; }
  @keyframes q-rocket {
    0% { transform: translateY(0); opacity: 0; }
    5% { transform: translateY(0); opacity: 1; }
    34% { transform: translateY(0); opacity: 1; animation-timing-function: cubic-bezier(0.55, 0, 0.9, 0.45); }
    78%, 100% { transform: translateY(-150px); opacity: 1; }
  }
  .q-shake { animation: q-shake 4.5s linear infinite; }
  @keyframes q-shake {
    0%, 20% { transform: translateX(0); }
    22%, 26%, 30%, 34%, 38% { transform: translateX(-0.8px); }
    24%, 28%, 32%, 36% { transform: translateX(0.8px); }
    40%, 100% { transform: translateX(0); }
  }
  .q-flame { animation: q-flame 4.5s linear infinite; }
  @keyframes q-flame {
    0%, 24% { opacity: 0; transform: scale(0.4, 0.2); }
    27%, 31%, 35%, 39%, 43%, 47%, 51%, 55%, 59%, 63%, 67%, 71%, 75% { opacity: 1; transform: scale(1, 1.25); }
    29%, 33%, 37%, 41%, 45%, 49%, 53%, 57%, 61%, 65%, 69%, 73%, 77% { opacity: 1; transform: scale(0.85, 0.85); }
    80%, 100% { opacity: 0; transform: scale(0.4, 0.2); }
  }
  .q-smoke { animation: q-smoke 4.5s ease-out infinite; }
  @keyframes q-smoke {
    0%, 6% { opacity: 0; transform: scale(0.2, 0.2); }
    30% { opacity: 1; transform: scale(0.9, 0.9); }
    50% { opacity: 1; transform: scale(1.3, 1.1); }
    80% { opacity: 0.8; transform: scale(1.6, 1.2); }
    100% { opacity: 0; transform: scale(1.8, 1.2); }
  }
</style>
