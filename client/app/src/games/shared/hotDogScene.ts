/**
 * hotDogScene.ts — Hot Dog Shop's 3D hot dog (three.js, phone only).
 *
 * A low-poly dog on a checked paper tray: two bun halves, a glossy sausage
 * with grill marks. An orthographic camera maps one world unit to one CSS
 * pixel, so the dog lands exactly on the stage's `DogZone` (the hit zone and
 * the 2D condiment overlay use the same numbers). three.js is imported on
 * demand; `create()` resolves null when WebGL is unavailable and the caller
 * draws the SVG dog instead.
 *
 * Pixel ratio is capped at 2; `dispose()` frees every geometry, material,
 * texture and the WebGL context.
 */
import type { DogZone } from "./hotDogShop";

type Three = typeof import("three");

/** Per-frame pose of the dog. */
export interface DogPose {
  /** Horizontal slide from the resting spot, px (negative = off to the left). */
  dx: number;
  /** Vertical hop, px (negative = up). */
  dy: number;
  /** Size scale (mini / classic / footlong). */
  scale: number;
  /** 0–1: squash from a landing squirt. */
  squash: number;
  /** Roll in radians (the send-off wobble). */
  roll: number;
}

/** Tilt towards the camera so the top of the sausage shows. */
const TILT_X = 0.62;

export class HotDogScene {
  private T: Three;
  private renderer: import("three").WebGLRenderer;
  private scene: import("three").Scene;
  private camera: import("three").OrthographicCamera;
  private dog: import("three").Group;
  private textures: import("three").Texture[] = [];
  private w = 1;
  private h = 1;
  private zone: DogZone = { cx: 0, cy: 0, w: 1, h: 1 };
  private disposed = false;

  private constructor(T: Three, renderer: import("three").WebGLRenderer) {
    this.T = T;
    this.renderer = renderer;
    this.scene = new T.Scene();
    this.camera = new T.OrthographicCamera(-1, 1, 1, -1, -2000, 2000);
    this.camera.position.set(0, 0, 1000);
    this.camera.lookAt(0, 0, 0);

    const hemi = new T.HemisphereLight(0xfff4e0, 0x7a4b28, 1.5);
    const key = new T.DirectionalLight(0xffffff, 2.1);
    key.position.set(-0.35, 1, 0.9);
    const rim = new T.DirectionalLight(0xffd6a0, 0.7);
    rim.position.set(0.8, 0.3, -0.6);
    this.scene.add(hemi, key, rim);

    this.dog = this.buildDog();
    this.scene.add(this.dog);
  }

  /** Lazy-load three.js and start a renderer in `container`; null without WebGL. */
  static async create(container: HTMLElement): Promise<HotDogScene | null> {
    if (typeof window === "undefined" || typeof window.WebGLRenderingContext === "undefined") return null;
    let T: Three;
    try {
      T = await import("three");
    } catch {
      return null;
    }
    let renderer: import("three").WebGLRenderer;
    try {
      renderer = new T.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power" });
    } catch {
      return null;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.setClearColor(0x000000, 0);
    const el = renderer.domElement;
    el.style.width = "100%";
    el.style.height = "100%";
    el.style.display = "block";
    el.style.pointerEvents = "none";
    el.setAttribute("aria-hidden", "true");
    container.appendChild(el);
    return new HotDogScene(T, renderer);
  }

  /** A small red-and-white checker for the paper tray. */
  private checkerTexture(): import("three").Texture | null {
    if (typeof document === "undefined") return null;
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 64;
    const g = c.getContext("2d");
    if (!g) return null;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        g.fillStyle = (x + y) % 2 === 0 ? "#e8443a" : "#fff6ea";
        g.fillRect(x * 8, y * 8, 8, 8);
      }
    }
    const tex = new this.T.CanvasTexture(c);
    tex.colorSpace = this.T.SRGBColorSpace;
    tex.wrapS = this.T.RepeatWrapping;
    tex.wrapT = this.T.RepeatWrapping;
    tex.repeat.set(3, 1.4);
    this.textures.push(tex);
    return tex;
  }

  /** The dog at unit size: bun length 1 along x, centred on the origin. */
  private buildDog(): import("three").Group {
    const T = this.T;
    const group = new T.Group();

    // Paper tray.
    const map = this.checkerTexture();
    const tray = new T.Mesh(
      new T.BoxGeometry(1.18, 0.05, 0.56),
      new T.MeshStandardMaterial({ color: 0xffffff, map: map ?? undefined, roughness: 0.95 }),
    );
    tray.position.set(0, -0.19, 0);
    const lip = new T.Mesh(
      new T.BoxGeometry(1.22, 0.07, 0.6),
      new T.MeshStandardMaterial({ color: 0xc7322b, roughness: 0.9 }),
    );
    lip.position.set(0, -0.215, 0);
    group.add(lip, tray);

    // Bun: two soft halves either side of the sausage.
    const bunMat = new T.MeshStandardMaterial({ color: 0xe8a74e, roughness: 0.82 });
    const bunTopMat = new T.MeshStandardMaterial({ color: 0xc9792e, roughness: 0.75 });
    const bunGeo = new T.CapsuleGeometry(0.12, 0.76, 6, 14);
    for (const z of [-0.1, 0.1]) {
      const half = new T.Mesh(bunGeo, bunMat);
      half.rotation.z = Math.PI / 2;
      half.scale.set(0.78, 1, 0.82);
      half.position.set(0, -0.06, z);
      group.add(half);
      // A toasted crown on the outer edge of each half.
      const crown = new T.Mesh(bunGeo, bunTopMat);
      crown.rotation.z = Math.PI / 2;
      crown.scale.set(0.5, 0.94, 0.5);
      crown.position.set(0, -0.01, z * 1.3);
      group.add(crown);
    }

    // Sausage: glossy, sticking out past the bun at both ends.
    const sausage = new T.Mesh(
      new T.CapsuleGeometry(0.078, 0.98, 8, 16),
      new T.MeshStandardMaterial({ color: 0xb5452c, roughness: 0.38, metalness: 0.04 }),
    );
    sausage.rotation.z = Math.PI / 2;
    sausage.position.set(0, 0.04, 0);
    group.add(sausage);

    // Grill marks across the top.
    const markGeo = new T.BoxGeometry(0.026, 0.02, 0.15);
    const markMat = new T.MeshStandardMaterial({ color: 0x5a1a0e, roughness: 0.6 });
    for (const x of [-0.33, -0.11, 0.11, 0.33]) {
      const m = new T.Mesh(markGeo, markMat);
      m.position.set(x, 0.112, 0);
      m.rotation.y = 0.55;
      group.add(m);
    }

    group.rotation.x = TILT_X;
    return group;
  }

  /** Fit the camera to the stage (CSS px) and remember the dog's zone. */
  resize(w: number, h: number, zone: DogZone): void {
    if (this.disposed || w <= 0 || h <= 0) return;
    this.w = w;
    this.h = h;
    this.zone = zone;
    this.renderer.setSize(w, h, false);
    this.camera.left = -w / 2;
    this.camera.right = w / 2;
    this.camera.top = h / 2;
    this.camera.bottom = -h / 2;
    this.camera.updateProjectionMatrix();
  }

  render(pose: DogPose): void {
    if (this.disposed) return;
    const L = this.zone.w * pose.scale;
    const sq = Math.max(0, Math.min(1, pose.squash));
    this.dog.scale.set(L * (1 + sq * 0.035), L * (1 - sq * 0.08), L);
    this.dog.position.set(this.zone.cx - this.w / 2 + pose.dx, this.h / 2 - this.zone.cy - pose.dy, 0);
    this.dog.rotation.set(TILT_X, 0, pose.roll);
    this.renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const geometries = new Set<import("three").BufferGeometry>();
    const materials = new Set<import("three").Material>();
    this.scene.traverse((child) => {
      const mesh = child as import("three").Mesh;
      if (!(mesh as { isMesh?: boolean }).isMesh) return;
      geometries.add(mesh.geometry);
      const m = mesh.material;
      if (Array.isArray(m)) m.forEach((x) => materials.add(x));
      else materials.add(m);
    });
    geometries.forEach((g) => g.dispose());
    materials.forEach((m) => m.dispose());
    this.textures.forEach((t) => t.dispose());
    this.textures = [];
    this.scene.clear();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}
