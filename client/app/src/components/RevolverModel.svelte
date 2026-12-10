<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import { isIconName } from "../lib/icons";
  import type { IconName } from "../lib/icons";

  // 2.12: three.js (~1.2 MB) is lazy-loaded only when this component mounts,
  // so phones that never play Western Standoff never download it. The type
  // queries below are type-only and erased at compile time.
  type ThreeModule = typeof import("three");
  type GLTFLoaderModule = typeof import("three/examples/jsm/loaders/GLTFLoader.js");

  export let compact = false;
  export let spinning = true;

  const LOAD_TIMEOUT_MS = 8_000;
  /** Turntable speed, frame-rate independent (it used to spin 2× on 120 Hz phones). */
  const SPIN_RAD_PER_SEC = 0.6;
  /**
   * Fallback art when WebGL or the model fails. A dedicated `revolver` icon
   * is requested; until it lands in lib/icons.ts the game's hat mark stands in
   * (the platform 🔫 renders as a water pistol on most phones).
   */
  const REVOLVER_ICON: string = "revolver";
  const FALLBACK_ICON: IconName = isIconName(REVOLVER_ICON) ? REVOLVER_ICON : "mark-western-standoff";

  let container: HTMLDivElement;
  let renderer: import("three").WebGLRenderer | null = null;
  let scene: import("three").Scene | null = null;
  let camera: import("three").PerspectiveCamera | null = null;
  let frameId = 0;
  let resizeObserver: ResizeObserver | null = null;
  let revolver: import("three").Object3D | null = null;
  let isLoading = true;
  let loadError = "";
  let loadTimeout: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  let lastFrameAt = 0;
  let reducedMotion = false;

  $: shouldSpin = spinning && !reducedMotion;
  // Restart the loop when spinning resumes; render a still frame when it stops.
  $: if (shouldSpin) startLoop();
  $: if (!shouldSpin) renderOnce();

  /** Free a material and any textures it references (GPU memory). */
  function disposeMaterial(material: import("three").Material) {
    for (const value of Object.values(material)) {
      if (value && typeof value === "object" && (value as { isTexture?: boolean }).isTexture) {
        (value as import("three").Texture).dispose();
      }
    }
    material.dispose();
  }

  /** CLI-22: release every geometry/material/texture held by the scene. */
  function disposeObjectTree(root: import("three").Object3D | null) {
    root?.traverse((child) => {
      const mesh = child as import("three").Mesh;
      if (!(mesh as { isMesh?: boolean }).isMesh) return;
      mesh.geometry?.dispose();
      const material = mesh.material;
      if (Array.isArray(material)) material.forEach(disposeMaterial);
      else if (material) disposeMaterial(material);
    });
  }

  function setLoadError(message: string) {
    clearLoadTimeout();
    isLoading = false;
    loadError = message;
  }

  function clearLoadState() {
    clearLoadTimeout();
    isLoading = false;
    loadError = "";
  }

  function clearLoadTimeout() {
    if (loadTimeout) {
      clearTimeout(loadTimeout);
      loadTimeout = null;
    }
  }

  function resizeRenderer() {
    if (!renderer || !camera || !container) return;
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (!width || !height) return;

    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderOnce();
  }

  function renderOnce() {
    if (!renderer || !scene || !camera) return;
    renderer.render(scene, camera);
  }

  function startLoop() {
    if (frameId || !renderer) return;
    lastFrameAt = 0;
    frameId = requestAnimationFrame(animate);
  }

  function animate(now: number) {
    frameId = 0;
    if (!renderer || !scene || !camera) return;

    const dt = lastFrameAt ? Math.min(0.1, (now - lastFrameAt) / 1000) : 0;
    lastFrameAt = now;
    if (revolver && shouldSpin) {
      revolver.rotation.y += SPIN_RAD_PER_SEC * dt;
    }

    renderer.render(scene, camera);
    // Idle (not spinning): stop the loop instead of re-rendering a still frame.
    if (shouldSpin) frameId = requestAnimationFrame(animate);
  }

  onMount(async () => {
    destroyed = false;
    isLoading = true;
    loadError = "";
    try {
      reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      reducedMotion = false;
    }

    if (!container) {
      setLoadError("3D viewport unavailable");
      return;
    }

    if (typeof window === "undefined" || typeof window.WebGLRenderingContext === "undefined") {
      setLoadError("WebGL unavailable on this device");
      return;
    }

    // 2.12: lazy-load three.js on demand.
    let modules: [ThreeModule, GLTFLoaderModule];
    try {
      modules = await Promise.all([
        import("three"),
        import("three/examples/jsm/loaders/GLTFLoader.js"),
      ]);
    } catch {
      if (!destroyed) setLoadError("3D engine failed to load");
      return;
    }
    // CLI-22: destroyed while the import was pending → no WebGL context, no DOM.
    if (destroyed || !container) return;

    const [T, gltfModule] = modules;

    scene = new T.Scene();

    camera = new T.PerspectiveCamera(35, 1, 0.1, 100);
    camera.position.set(0, 1.1, 7.5);
    camera.lookAt(0, 0, 0);

    try {
      renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setLoadError("WebGL failed to start");
      scene = null;
      camera = null;
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.setClearColor(0x000000, 0);
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.style.display = "block";
    container.appendChild(renderer.domElement);

    loadTimeout = setTimeout(() => {
      if (destroyed || !isLoading) return;
      setLoadError("3D model took too long to load");
    }, LOAD_TIMEOUT_MS);

    const keyLight = new T.DirectionalLight(0xfff4d6, 2.2);
    keyLight.position.set(5, 5, 6);
    const fillLight = new T.DirectionalLight(0x60a5fa, 0.8);
    fillLight.position.set(-4, 3, 4);
    scene.add(new T.AmbientLight(0xffffff, 1.5), keyLight, fillLight);

    const loader = new gltfModule.GLTFLoader();
    loader.load(
      "/revolver.glb",
      (gltf) => {
        if (destroyed || !scene) {
          // Loaded after destroy: free it instead of leaking GPU buffers.
          disposeObjectTree(gltf.scene);
          return;
        }

        revolver = gltf.scene;
        const box = new T.Box3().setFromObject(revolver);
        const size = box.getSize(new T.Vector3());
        const center = box.getCenter(new T.Vector3());
        const maxAxis = Math.max(size.x, size.y, size.z, 0.001);
        const scale = 3.2 / maxAxis;

        revolver.scale.setScalar(scale);
        revolver.position.set(
          -center.x * scale,
          -center.y * scale,
          -center.z * scale,
        );
        revolver.rotation.x = -0.2;
        revolver.rotation.y = Math.PI * 0.25;

        revolver.traverse((child) => {
          if (child instanceof T.Mesh) {
            child.castShadow = false;
            child.receiveShadow = false;
          }
        });

        scene.add(revolver);
        clearLoadState();
        resizeRenderer();
        if (shouldSpin) startLoop();
      },
      undefined,
      () => {
        if (destroyed) return;
        setLoadError("3D model unavailable");
      },
    );

    resizeRenderer();
    resizeObserver = new ResizeObserver(() => resizeRenderer());
    resizeObserver.observe(container);
    if (shouldSpin) startLoop();
    else renderOnce();
  });

  onDestroy(() => {
    destroyed = true;
    clearLoadTimeout();
    if (frameId) cancelAnimationFrame(frameId);
    lastFrameAt = 0;
    resizeObserver?.disconnect();

    frameId = 0;
    resizeObserver = null;

    // CLI-22: free geometries, materials, textures and the WebGL context.
    disposeObjectTree(scene);
    scene = null;
    camera = null;
    revolver = null;

    if (renderer) {
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
      renderer = null;
    }
  });
</script>

<div class="western-standoff-theme relative overflow-hidden rounded-3xl bg-gradient-to-br from-amber-950/80 via-orange-950/60 to-slate-950/70 shadow-2xl">
  <div bind:this={container} class={compact ? "h-48 w-full" : "h-72 w-full sm:h-80"}></div>

  <div class="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(251,191,36,0.18),transparent_60%)]"></div>

  {#if isLoading && !loadError}
    <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/20 text-center">
      <div class="h-12 w-12 animate-spin rounded-full border-4 border-amber-100/20 border-t-amber-200"></div>
      <div class="rounded-full border border-amber-300/25 bg-black/45 px-4 py-2 text-xs font-semibold uppercase tracking-[0.25em] text-amber-100">
        Loading revolver
      </div>
    </div>
  {/if}

  {#if loadError}
    <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/30 px-6 text-center" data-testid="revolver-fallback">
      <Icon name={FALLBACK_ICON} size={compact ? 72 : 96} label="Revolver" />
      <p class="revolver-note">{loadError} — the duel plays the same.</p>
    </div>
  {/if}
</div>

<style>
  .revolver-note {
    max-width: 18rem;
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1.3;
    color: rgba(254, 243, 199, 0.85);
  }
</style>
