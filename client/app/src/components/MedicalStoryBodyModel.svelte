<script lang="ts">
  /**
   * MedicalStoryBodyModel — Medical Story's 3D body (phone picker, TV and
   * result highlight).
   *
   * Touch (review M7): while `interactive` the model holds still, so a tap
   * lands on the part under the finger. The canvas allows vertical panning
   * (`touch-action: pan-y`): a vertical swipe scrolls the page (the browser
   * cancels the pointer, which never selects), a sideways drag turns the
   * model, and only a tap (< 8 px of travel) selects. The turn button flips
   * front/back without dragging. Displays (not interactive) rotate slowly,
   * except under prefers-reduced-motion, where nothing moves or pulses.
   */
  import { onMount, onDestroy } from "svelte";
  import Icon from "./Icon.svelte";

  // 2.12: three.js (~1.2 MB) is lazy-loaded only when this component mounts.
  // Type queries below are type-only and erased at compile time.
  type ThreeModule = typeof import("three");
  type GLTFLoaderModule = typeof import("three/examples/jsm/loaders/GLTFLoader.js");
  let THREE: ThreeModule | null = null;

  export let allowedParts: string[] = [];
  export let selectedPart = "";
  export let interactive = false;
  export let compact = false;
  /** Height/width classes that replace the default sizes (the TV sizes it in vh). */
  export let sizeClass = "";

  interface BodyTarget {
    position: [number, number, number];
    size: [number, number, number];
  }

  const BODY_PART_TARGETS: Record<string, BodyTarget> = {
    head: { position: [0, 1.82, 0.02], size: [0.45, 0.42, 0.4] },
    forehead: { position: [0, 1.95, 0.2], size: [0.28, 0.14, 0.14] },
    "left eye": { position: [-0.12, 1.86, 0.3], size: [0.1, 0.1, 0.1] },
    "right eye": { position: [0.12, 1.86, 0.3], size: [0.1, 0.1, 0.1] },
    nose: { position: [0, 1.73, 0.34], size: [0.12, 0.16, 0.12] },
    mouth: { position: [0, 1.58, 0.32], size: [0.18, 0.1, 0.12] },
    "left ear": { position: [-0.26, 1.78, 0.02], size: [0.1, 0.18, 0.12] },
    "right ear": { position: [0.26, 1.78, 0.02], size: [0.1, 0.18, 0.12] },
    neck: { position: [0, 1.42, 0.04], size: [0.22, 0.18, 0.18] },
    "left shoulder": { position: [-0.45, 1.32, 0.02], size: [0.22, 0.2, 0.2] },
    "right shoulder": { position: [0.45, 1.32, 0.02], size: [0.22, 0.2, 0.2] },
    chest: { position: [0, 1.1, 0.16], size: [0.62, 0.4, 0.25] },
    stomach: { position: [0, 0.76, 0.18], size: [0.55, 0.32, 0.24] },
    "left arm": { position: [-0.7, 1.0, 0.02], size: [0.2, 0.5, 0.2] },
    "right arm": { position: [0.7, 1.0, 0.02], size: [0.2, 0.5, 0.2] },
    "left elbow": { position: [-0.72, 0.68, 0.04], size: [0.18, 0.18, 0.18] },
    "right elbow": { position: [0.72, 0.68, 0.04], size: [0.18, 0.18, 0.18] },
    "left hand": { position: [-0.72, 0.28, 0.08], size: [0.18, 0.2, 0.18] },
    "right hand": { position: [0.72, 0.28, 0.08], size: [0.18, 0.2, 0.18] },
    "left hip": { position: [-0.24, 0.42, 0.04], size: [0.2, 0.18, 0.2] },
    "right hip": { position: [0.24, 0.42, 0.04], size: [0.2, 0.18, 0.2] },
    "left leg": { position: [-0.2, -0.18, 0.04], size: [0.22, 0.72, 0.2] },
    "right leg": { position: [0.2, -0.18, 0.04], size: [0.22, 0.72, 0.2] },
    "left knee": { position: [-0.2, -0.5, 0.08], size: [0.18, 0.18, 0.18] },
    "right knee": { position: [0.2, -0.5, 0.08], size: [0.18, 0.18, 0.18] },
    "left foot": { position: [-0.2, -1.1, 0.16], size: [0.2, 0.14, 0.35] },
    "right foot": { position: [0.2, -1.1, 0.16], size: [0.2, 0.14, 0.35] },
    back: { position: [0, 0.98, -0.18], size: [0.62, 0.88, 0.16] },
    spine: { position: [0, 0.82, -0.22], size: [0.14, 0.78, 0.12] },
    // In front of the stomach box (z 0.06–0.30) so it can be tapped from the front.
    spleen: { position: [-0.2, 0.72, 0.32], size: [0.16, 0.16, 0.1] },
  };
  const MODEL_VIEW_BOUNDS = {
    minX: -0.95,
    maxX: 0.95,
    minY: -1.28,
    maxY: 2.08,
    minZ: -0.4,
    maxZ: 0.45,
  };

  let container: HTMLDivElement;
  let renderer: import("three").WebGLRenderer | null = null;
  let scene: import("three").Scene | null = null;
  let camera: import("three").PerspectiveCamera | null = null;
  let frameId = 0;
  let resizeObserver: ResizeObserver | null = null;
  let rootGroup: import("three").Group | null = null;
  let hitboxGroup: import("three").Group | null = null;
  let highlightPulse = 0;
  let loadError = "";
  let modelLoaded = false;
  let isDragging = false;
  let dragMoved = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragRotationStart = 0;
  /** Where the turn button is easing the model to (null: not turning). */
  let targetRotation: number | null = null;
  const reducedMotion = typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  /** Travel (px) beyond which a press is a drag, not a tap. */
  const TAP_SLOP_PX = 8;
  let raycaster: import("three").Raycaster | null = null;
  let pointer: import("three").Vector2 | null = null;
  const hitboxMap = new Map<string, import("three").Mesh>();
  let renderablePartKey = "";
  /** CLI-22: set on destroy so a still-pending three.js/model load bails out. */
  let destroyed = false;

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

  function getRenderableParts(): string[] {
    const source = allowedParts.length > 0 ? allowedParts : Object.keys(BODY_PART_TARGETS);
    return source.filter((part) => BODY_PART_TARGETS[part]);
  }

  function syncHitboxStyles() {
    for (const [part, mesh] of hitboxMap.entries()) {
      const material = mesh.material as import("three").MeshStandardMaterial;
      const isSelected = part === selectedPart;
      material.color.set(0xf59e0b);
      material.emissive.set(0xf59e0b);
      material.emissiveIntensity = isSelected ? 0.9 + (reducedMotion ? 0 : Math.sin(highlightPulse) * 0.18) : 0;
      material.opacity = isSelected ? 0.34 : 0;
      mesh.scale.setScalar(isSelected ? 1.08 : 1);
    }
  }

  function rebuildHitboxes() {
    if (!scene || !rootGroup || !THREE) return;

    if (hitboxGroup) {
      rootGroup.remove(hitboxGroup);
      for (const child of hitboxGroup.children) {
        const mesh = child as import("three").Mesh;
        mesh.geometry.dispose();
        (mesh.material as import("three").Material).dispose();
      }
    }

    hitboxGroup = new THREE.Group();
    hitboxMap.clear();

    for (const part of getRenderableParts()) {
      const target = BODY_PART_TARGETS[part];
      const geometry = new THREE.BoxGeometry(...target.size);
      const material = new THREE.MeshStandardMaterial({
        color: 0xf59e0b,
        emissive: 0xf59e0b,
        transparent: true,
        opacity: 0,
        roughness: 0.3,
        metalness: 0.15,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.set(target.position[0], target.position[1], target.position[2]);
      mesh.userData.bodyPart = part;
      hitboxGroup.add(mesh);
      hitboxMap.set(part, mesh);
    }

    rootGroup.add(hitboxGroup);
    syncHitboxStyles();
  }

  function resizeRenderer() {
    if (!renderer || !camera || !container) return;
    const { clientWidth, clientHeight } = container;
    if (!clientWidth || !clientHeight) return;
    renderer.setSize(clientWidth, clientHeight, false);
    camera.aspect = clientWidth / clientHeight;
    camera.updateProjectionMatrix();
  }

  function handlePointerDown(event: PointerEvent) {
    if (!renderer || !rootGroup) return;

    isDragging = true;
    dragMoved = false;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    dragRotationStart = rootGroup.rotation.y;
    targetRotation = null;
    // Mouse/pen only: capturing a touch would keep it from becoming a page scroll.
    if (event.pointerType !== "touch") renderer.domElement.setPointerCapture(event.pointerId);
  }

  function handlePointerMove(event: PointerEvent) {
    if (!isDragging || !rootGroup) return;

    const deltaX = event.clientX - dragStartX;
    const deltaY = event.clientY - dragStartY;
    if (Math.abs(deltaX) > TAP_SLOP_PX || Math.abs(deltaY) > TAP_SLOP_PX) {
      dragMoved = true;
    }

    // Only a sideways drag turns the model; vertical travel is the page's.
    if (Math.abs(deltaX) > TAP_SLOP_PX) rootGroup.rotation.y = dragRotationStart + deltaX * 0.012;
  }

  function endDrag(event: PointerEvent) {
    if (renderer?.domElement.hasPointerCapture(event.pointerId)) {
      renderer.domElement.releasePointerCapture(event.pointerId);
    }
    isDragging = false;
  }

  function handlePointerUp(event: PointerEvent) {
    if (!renderer) return;
    if (!dragMoved) handleSelection(event);
    endDrag(event);
  }

  /** The browser took the gesture (a scroll): never a selection. */
  function handlePointerCancel(event: PointerEvent) {
    endDrag(event);
  }

  /** Turn the model to face front/back (V8), without dragging. */
  function turnAround() {
    if (!rootGroup) return;
    const next = (targetRotation ?? rootGroup.rotation.y) + Math.PI;
    if (reducedMotion) {
      rootGroup.rotation.y = next;
      targetRotation = null;
    } else {
      targetRotation = next;
    }
  }

  function handleSelection(event: PointerEvent) {
    if (!interactive || !renderer || !camera || !hitboxGroup || !raycaster || !pointer) return;

    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    raycaster.setFromCamera(pointer, camera);
    const intersections = raycaster.intersectObjects(hitboxGroup.children, false);
    const match = intersections.find((entry) => typeof entry.object.userData.bodyPart === "string");
    if (!match) return;

    selectedPart = String(match.object.userData.bodyPart);
    syncHitboxStyles();
  }

  function animate() {
    if (!renderer || !scene || !camera || !rootGroup) return;
    highlightPulse += 0.08;
    if (targetRotation !== null) {
      const delta = targetRotation - rootGroup.rotation.y;
      if (Math.abs(delta) < 0.01) {
        rootGroup.rotation.y = targetRotation;
        targetRotation = null;
      } else {
        rootGroup.rotation.y += delta * 0.16;
      }
    } else if (!isDragging && !interactive && !reducedMotion) {
      // Displays turn slowly; the phone picker holds still so taps land.
      rootGroup.rotation.y += 0.0015;
    }
    syncHitboxStyles();
    renderer.render(scene, camera);
    frameId = requestAnimationFrame(animate);
  }

  onMount(async () => {
    // 2.12: lazy-load three.js on demand.
    let modules: [ThreeModule, GLTFLoaderModule];
    try {
      modules = await Promise.all([
        import("three"),
        import("three/examples/jsm/loaders/GLTFLoader.js"),
      ]);
    } catch {
      if (!destroyed) loadError = "3D engine failed to load";
      return;
    }
    // CLI-22: the component may have been destroyed while the import was
    // pending — never create a WebGL context / touch the DOM after that.
    if (destroyed || !container) return;

    const [T, gltfModule] = modules;
    THREE = T;
    raycaster = new T.Raycaster();
    pointer = new T.Vector2();

    scene = new T.Scene();

    camera = new T.PerspectiveCamera(30, 1, 0.1, 100);
    camera.position.set(0, 0.42, 8.8);
    camera.lookAt(0, 0.42, 0);

    try {
      renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      loadError = "WebGL failed to start";
      scene = null;
      camera = null;
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.shadowMap.enabled = false;
    renderer.setClearColor(0x000000, 0);
    renderer.domElement.style.display = "block";
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    container.appendChild(renderer.domElement);

    const ambient = new T.AmbientLight(0xffffff, 1.4);
    const keyLight = new T.DirectionalLight(0xffffff, 1.5);
    keyLight.position.set(3, 6, 6);
    const fillLight = new T.DirectionalLight(0x60a5fa, 0.8);
    fillLight.position.set(-4, 3, 4);
    scene.add(ambient, keyLight, fillLight);

    rootGroup = new T.Group();
    scene.add(rootGroup);

    const loader = new gltfModule.GLTFLoader();
    loader.load(
      "/human_dude_guy.glb",
      (gltf) => {
        const model = gltf.scene;
        if (destroyed || !rootGroup) {
          // Loaded after destroy: free it instead of leaking GPU buffers.
          disposeObjectTree(model);
          return;
        }
        model.rotation.y = Math.PI;

        const box = new T.Box3().setFromObject(model);
        const size = box.getSize(new T.Vector3());
        const center = box.getCenter(new T.Vector3());
        const scale = Math.min(1.9 / Math.max(size.x, 0.001), 3.36 / Math.max(size.y, 0.001), 0.85 / Math.max(size.z, 0.001));
        model.scale.setScalar(scale);

        const scaledCenter = center.clone().multiplyScalar(scale);
        const scaledMin = new T.Vector3(
          MODEL_VIEW_BOUNDS.minX,
          MODEL_VIEW_BOUNDS.minY,
          MODEL_VIEW_BOUNDS.minZ,
        );
        const scaledMax = new T.Vector3(
          MODEL_VIEW_BOUNDS.maxX,
          MODEL_VIEW_BOUNDS.maxY,
          MODEL_VIEW_BOUNDS.maxZ,
        );
        const targetCenter = scaledMin.clone().add(scaledMax).multiplyScalar(0.5);
        model.position.set(
          targetCenter.x - scaledCenter.x,
          targetCenter.y - scaledCenter.y,
          targetCenter.z - scaledCenter.z,
        );

        model.traverse((child) => {
          if (child instanceof T.Mesh) {
            child.castShadow = false;
            child.receiveShadow = false;
          }
        });

        rootGroup.add(model);
        rootGroup.rotation.y = Math.PI;
        modelLoaded = true;
        rebuildHitboxes();
      },
      undefined,
      () => {
        if (destroyed) return;
        loadError = "3D model unavailable";
        rebuildHitboxes();
      },
    );

    resizeRenderer();
    resizeObserver = new ResizeObserver(() => resizeRenderer());
    resizeObserver.observe(container);
    renderer.domElement.addEventListener("pointerdown", handlePointerDown);
    renderer.domElement.addEventListener("pointermove", handlePointerMove);
    renderer.domElement.addEventListener("pointerup", handlePointerUp);
    renderer.domElement.addEventListener("pointercancel", handlePointerCancel);
    frameId = requestAnimationFrame(animate);
  });

  onDestroy(() => {
    destroyed = true;
    if (frameId) cancelAnimationFrame(frameId);
    frameId = 0;
    if (resizeObserver) resizeObserver.disconnect();
    resizeObserver = null;

    // CLI-22: free GPU resources (model + hitbox geometries/materials) and
    // the WebGL context itself — browsers cap live contexts (~16), so each
    // leaked one eventually kills 3D rendering for the whole tab.
    disposeObjectTree(scene);
    hitboxMap.clear();
    hitboxGroup = null;
    rootGroup = null;
    scene = null;
    camera = null;

    if (renderer) {
      renderer.domElement.removeEventListener("pointerdown", handlePointerDown);
      renderer.domElement.removeEventListener("pointermove", handlePointerMove);
      renderer.domElement.removeEventListener("pointerup", handlePointerUp);
      renderer.domElement.removeEventListener("pointercancel", handlePointerCancel);
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
      renderer = null;
    }
  });

  $: renderablePartKey = getRenderableParts().join("|");

  $: if (rootGroup) {
    renderablePartKey;
    rebuildHitboxes();
  }

  $: syncHitboxStyles();
</script>

<div class="relative overflow-hidden rounded-2xl bg-transparent" data-testid="ms-body-model">
  <div
    bind:this={container}
    class={`${sizeClass || (compact ? "h-52 w-full sm:h-60" : "h-64 w-full sm:h-80")} ${interactive ? "ms-body-touch cursor-grab active:cursor-grabbing" : ""}`}
  ></div>

  {#if selectedPart}
    <div class="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2">
      {#key selectedPart}
        <span class="ms-part-pill rounded-full px-3 py-1 text-xs font-semibold shadow-sm">{selectedPart}</span>
      {/key}
    </div>
  {:else if interactive}
    <div class="ms-hint pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full px-3 py-1 text-[11px] font-medium shadow-sm">
      Tap where it hurts
    </div>
  {/if}

  {#if interactive && modelLoaded}
    <div class="ms-hint pointer-events-none absolute top-3 left-3 rounded-full px-3 py-1 text-[11px] font-medium shadow-sm">
      Drag sideways to turn
    </div>
    <button type="button" class="icon-btn absolute top-1.5 right-1.5" aria-label="Turn the body around" on:click={turnAround} data-testid="ms-body-turn">
      <Icon name="swap" size="1.25rem" />
    </button>
  {/if}

  {#if loadError}
    <div class="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 rounded-full bg-amber-100 px-3 py-1 text-[11px] font-medium text-amber-700 shadow-sm">
      {loadError}
    </div>
  {/if}
</div>

<style>
  /* Vertical swipes scroll the page; sideways drags and taps are ours. */
  .ms-body-touch { touch-action: pan-y; }
  .ms-hint {
    color: var(--text-muted);
    background: var(--bg-overlay);
    border: 1px solid var(--border-default);
  }
  .ms-part-pill {
    display: inline-block;
    white-space: nowrap;
    color: #1c1305;
    background: #fbbf24;
    animation: ms-pill-pop 320ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  @keyframes ms-pill-pop {
    from { transform: scale(0.9); opacity: 0.4; }
    to { transform: scale(1); opacity: 1; }
  }
</style>
