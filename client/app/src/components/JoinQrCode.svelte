<script lang="ts">
  /**
   * JoinQrCode.svelte — renders a QR code for `value` as a crisp SVG path
   * (no innerHTML, no network). Used by the TV lobby (UI-03).
   */
  import qrcode from "qrcode-generator";

  export let value: string;
  export let size = 176;
  export let label = "QR code";

  function buildPath(text: string): { d: string; n: number } {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
      }
    }
    return { d, n };
  }

  $: qr = buildPath(value);
  const QUIET = 2;
</script>

<svg
  class="join-qr"
  width={size}
  height={size}
  viewBox={`${-QUIET} ${-QUIET} ${qr.n + QUIET * 2} ${qr.n + QUIET * 2}`}
  role="img"
  aria-label={label}
  shape-rendering="crispEdges"
>
  <rect x={-QUIET} y={-QUIET} width={qr.n + QUIET * 2} height={qr.n + QUIET * 2} fill="#ffffff" rx="1.5" />
  <path d={qr.d} fill="#0c0b14" />
</svg>

<style>
  .join-qr { display: block; border-radius: 14px; box-shadow: 0 10px 30px -12px rgba(0, 0, 0, 0.6); }
</style>
