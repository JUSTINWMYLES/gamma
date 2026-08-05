<script lang="ts">
  import { onDestroy, onMount } from "svelte";

  // 2.12: three.js (~1.2 MB) is lazy-loaded only when this component mounts,
  // so phones that never play Western Standoff never download it. The type
  // queries below are type-only and erased at compile time.
  type ThreeModule = typeof import("three");
  type GLTFLoaderModule = typeof import("three/examples/jsm/loaders/GLTFLoader.js");
  let THREE: ThreeModule | null = null;
  let GLTFLoaderCtor: GLTFLoaderModule["GLTFLoader"] | null = null;

  export let compact = false;
  export let spinning = true;

  const LOAD_TIMEOUT_MS = 8_000;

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
  }

  function animate() {
    if (!renderer || !scene || !camera) return;

    if (revolver && spinning) {
      revolver.rotation.y += 0.01;
    }

    renderer.render(scene, camera);
    frameId = requestAnimationFrame(animate);
  }

  onMount(async () => {
    destroyed = false;
    isLoading = true;
    loadError = "";

    if (!container) {
      setLoadError("3D viewport unavailable");
      return;
    }

    if (typeof window === "undefined" || typeof window.WebGLRenderingContext === "undefined") {
      setLoadError("WebGL unavailable on this device");
      return;
    }

    // 2.12: lazy-load three.js on demand.
    try {
      const [three, gltfModule] = await Promise.all([
        import("three"),
        import("three/examples/jsm/loaders/GLTFLoader.js"),
      ]);
      THREE = three;
      GLTFLoaderCtor = gltfModule.GLTFLoader;
    } catch {
      setLoadError("3D engine failed to load");
      return;
    }
    if (destroyed) return;

    scene = new THREE.Scene();

    camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
    camera.position.set(0, 1.1, 7.5);
    camera.lookAt(0, 0, 0);

    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setLoadError("WebGL failed to start");
      scene = null;
      camera = null;
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setClearColor(0x000000, 0);
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.style.display = "block";
    container.appendChild(renderer.domElement);

    loadTimeout = setTimeout(() => {
      if (destroyed || !isLoading) return;
      setLoadError("3D model took too long to load");
    }, LOAD_TIMEOUT_MS);

    scene.add(
      new THREE.AmbientLight(0xffffff, 1.5),
      Object.assign(new THREE.DirectionalLight(0xfff4d6, 2.2), {
        position: new THREE.Vector3(5, 5, 6),
      }),
      Object.assign(new THREE.DirectionalLight(0x60a5fa, 0.8), {
        position: new THREE.Vector3(-4, 3, 4),
      }),
    );

    const loader = new GLTFLoaderCtor!();
    loader.load(
      "/revolver.glb",
      (gltf) => {
        if (destroyed || !scene) return;

        revolver = gltf.scene;
        const box = new THREE.Box3().setFromObject(revolver);
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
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
          if (THREE && child instanceof THREE.Mesh) {
            child.castShadow = false;
            child.receiveShadow = false;
          }
        });

        scene.add(revolver);
        clearLoadState();
        resizeRenderer();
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
    frameId = requestAnimationFrame(animate);
  });

  onDestroy(() => {
    destroyed = true;
    clearLoadTimeout();
    if (frameId) cancelAnimationFrame(frameId);
    resizeObserver?.disconnect();

    if (scene) {
      scene.traverse((child) => {
        if (!THREE || !(child instanceof THREE.Mesh)) return;
        child.geometry.dispose();
        if (Array.isArray(child.material)) {
          child.material.forEach((material) => material.dispose());
        } else {
          child.material.dispose();
        }
      });
    }

    if (renderer) {
      renderer.dispose();
      renderer.domElement.remove();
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
    <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/30 px-6 text-center">
      <div class="text-6xl">🔫</div>
      <div class="max-w-xs rounded-2xl border border-amber-300/35 bg-stone-950/80 px-4 py-3 text-sm font-medium text-amber-50 shadow-sm">
        {loadError}
      </div>
      <p class="max-w-xs text-xs uppercase tracking-[0.2em] text-amber-100/90">Using fallback art while the duel loads</p>
    </div>
  {/if}
</div>
