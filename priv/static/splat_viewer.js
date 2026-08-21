/**
 * SplatViewer — a LiveView hook that renders a 3D Gaussian splat.
 *
 * The rendering is PlayCanvas's. What this file owns is the lifecycle, which
 * is the part that goes wrong: a canvas in a LiveView has to survive
 * navigation, reconnects, resizes, backgrounded tabs and lost GPU contexts,
 * and each of those has its own way of leaving a dead grey box behind.
 *
 *   - destroyed()      cancel the frame loop, dispose GPU resources, drop
 *                      observers. Miss it and every navigation leaks a
 *                      renderer plus its buffers, which on a splat is tens of
 *                      megabytes at a time.
 *   - ResizeObserver   on the container, not window.onresize: a LiveView can
 *                      resize an element without the window changing at all.
 *   - devicePixelRatio capped. Mobile GPUs are tile-based, and splats are
 *                      overdraw with alpha blending, so a 3x backing store
 *                      costs 9x the fill rate. This is the single biggest
 *                      mobile lever, and it is not about arithmetic speed.
 *   - context loss     webglcontextlost / webglcontextrestored are not
 *                      optional on mobile. Without them the canvas is black
 *                      forever after a background-foreground cycle, and the
 *                      user has no way to know reloading would fix it.
 *   - visibility       IntersectionObserver plus visibilitychange, or the page
 *                      renders a scene nobody is looking at, on a battery.
 *
 * PlayCanvas is not bundled — it is 2 MB, and a hex package has no business
 * shipping that. It is imported at runtime from a URL the application
 * controls; see the README for wiring it to your own asset pipeline.
 */

const DEFAULT_ENGINE_URL = "/assets/playcanvas.mjs";

// Resolved once and shared: two viewers on a page must not each fetch the
// engine, and the import must not be retried on every mount if it fails.
let enginePromise = null;

function loadEngine(url) {
  if (!enginePromise) {
    enginePromise = import(/* @vite-ignore */ url).catch((error) => {
      // Cleared so a later mount can try again — a failure here is usually a
      // wrong path, and leaving it cached means fixing the path still shows
      // the old error until a full reload.
      enginePromise = null;
      throw error;
    });
  }

  return enginePromise;
}

/** Reads a `data-` attribute as a boolean, defaulting when absent. */
function boolAttr(el, name, fallback) {
  const value = el.dataset[name];
  if (value === undefined) return fallback;
  return value === "true";
}

/** Reads a `data-` attribute as a finite number, defaulting when unusable. */
function numAttr(el, name, fallback) {
  const value = parseFloat(el.dataset[name]);
  return Number.isFinite(value) ? value : fallback;
}

function parseCamera(el) {
  const raw = el.dataset.camera;
  if (!raw) return null;

  try {
    const camera = JSON.parse(raw);
    if (!Array.isArray(camera.position) || !Array.isArray(camera.target)) return null;
    return camera;
  } catch (_error) {
    return null;
  }
}

const SplatViewer = {
  mounted() {
    this.disposed = false;
    this.el.dataset.splatState = "loading";
    this.start();
  },

  destroyed() {
    this.dispose();
  },

  // A LiveView patch can replace the element's attributes without remounting
  // the hook. Only src is worth acting on — the others are read at build time
  // and changing them would mean rebuilding the scene anyway.
  updated() {
    if (this.disposed) return;

    const src = this.el.dataset.src;
    if (src && src !== this.currentSrc) {
      this.dispose();
      this.disposed = false;
      this.start();
    }
  },

  async start() {
    const el = this.el;
    this.currentSrc = el.dataset.src;

    const options = {
      src: el.dataset.src,
      camera: parseCamera(el),
      autorotate: boolAttr(el, "autorotate", false),
      background: el.dataset.background || "#111318",
      dprCap: numAttr(el, "dprCap", 2),
      pauseOffscreen: boolAttr(el, "pauseOffscreen", true),
      interactive: boolAttr(el, "interactive", true),
    };

    const engineUrl =
      el.dataset.engineUrl || window.SPLAT_VIEWER_ENGINE_URL || DEFAULT_ENGINE_URL;

    try {
      const pc = await loadEngine(engineUrl);

      // The hook can be destroyed while the engine is still downloading. Every
      // await below is a place the element may already be gone, and building
      // a renderer into a detached node leaks it with nothing left to call
      // destroyed().
      if (this.disposed) return;

      await this.build(pc, options);
    } catch (error) {
      this.fail(error);
    }
  },

  async build(pc, options) {
    const canvas = document.createElement("canvas");
    canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block;";
    this.canvas = canvas;
    this.el.appendChild(canvas);

    this.onContextLost = (event) => {
      // Without preventDefault the context is never restored, which is the
      // difference between a black canvas that recovers and one that does not.
      event.preventDefault();
      this.el.dataset.splatState = "context-lost";
      this.setStatus("Rendering paused — restoring…");
      this.stopLoop();
    };

    this.onContextRestored = () => {
      this.el.dataset.splatState = "ready";
      this.setStatus(null);
      this.startLoop();
    };

    canvas.addEventListener("webglcontextlost", this.onContextLost, false);
    canvas.addEventListener("webglcontextrestored", this.onContextRestored, false);

    const app = new pc.AppBase(canvas);
    this.app = app;

    const device = await pc.createGraphicsDevice(canvas, {
      deviceTypes: ["webgpu", "webgl2"],
      antialias: false,
    });

    if (this.disposed) {
      device.destroy();
      return;
    }

    const options_ = new pc.AppOptions();
    options_.graphicsDevice = device;
    options_.componentSystems = [pc.GSplatComponentSystem, pc.CameraComponentSystem];
    options_.resourceHandlers = [pc.GSplatHandler];
    app.init(options_);

    app.setCanvasFillMode(pc.FILLMODE_NONE);
    app.setCanvasResolution(pc.RESOLUTION_AUTO);

    this.applySize(options.dprCap);

    const camera = new pc.Entity("camera");
    camera.addComponent("camera", {
      clearColor: new pc.Color().fromString(options.background),
      fov: options.camera?.fov ?? 50,
      toneMapping: pc.TONEMAP_ACES,
    });
    app.root.addChild(camera);
    this.camera = camera;

    const asset = new pc.Asset("splat", "gsplat", { url: options.src });
    this.asset = asset;

    const loaded = new Promise((resolve, reject) => {
      asset.once("load", resolve);
      asset.once("error", reject);
    });

    app.assets.add(asset);
    app.assets.load(asset);
    await loaded;

    if (this.disposed) return;

    const entity = new pc.Entity("splat");
    entity.addComponent("gsplat", { asset });
    app.root.addChild(entity);
    this.entity = entity;

    this.frameCamera(pc, options);
    this.observe(options);

    this.el.dataset.splatState = "ready";
    this.setStatus(null);
    this.startLoop();
  },

  // The stored camera wins when there is one, because it was derived from the
  // scene's actual geometry at conversion time. Falling back to the bounding
  // box is a guess that a single stray splat can ruin.
  frameCamera(pc, options) {
    const camera = this.camera;

    if (options.camera) {
      const [px, py, pz] = options.camera.position;
      const [tx, ty, tz] = options.camera.target;
      camera.setPosition(px, py, pz);
      camera.lookAt(tx, ty, tz);
      this.orbitTarget = new pc.Vec3(tx, ty, tz);
      return;
    }

    const aabb = this.entity.gsplat?.instance?.meshInstance?.aabb;
    const centre = aabb ? aabb.center : new pc.Vec3(0, 0, 0);
    const radius = aabb ? aabb.halfExtents.length() : 1;
    const distance = Math.max(radius / Math.sin((camera.camera.fov * Math.PI) / 360), 1) * 1.25;

    camera.setPosition(centre.x + distance * 0.7, centre.y + radius * 0.35, centre.z + distance * 0.7);
    camera.lookAt(centre);
    this.orbitTarget = centre.clone();
  },

  observe(options) {
    // The container, not the window: a LiveView can resize an element with no
    // window event at all, and a splat rendered at the wrong aspect ratio is
    // subtly and permanently stretched.
    this.resizeObserver = new ResizeObserver(() => this.applySize(options.dprCap));
    this.resizeObserver.observe(this.el);

    if (options.pauseOffscreen) {
      this.intersectionObserver = new IntersectionObserver(
        (entries) => {
          this.visible = entries.some((entry) => entry.isIntersecting);
          this.updateRunning();
        },
        { threshold: 0.01 }
      );
      this.intersectionObserver.observe(this.el);

      this.onVisibility = () => {
        this.tabVisible = document.visibilityState === "visible";
        this.updateRunning();
      };
      document.addEventListener("visibilitychange", this.onVisibility);
      this.tabVisible = document.visibilityState === "visible";
    } else {
      this.visible = true;
      this.tabVisible = true;
    }

    if (options.autorotate) {
      this.autorotate = true;
      // Stopping on first interaction rather than resuming after a delay: a
      // scene that starts moving again while someone is reading it is worse
      // than one that stays where they left it.
      this.onInteract = () => {
        this.autorotate = false;
        this.canvas.removeEventListener("pointerdown", this.onInteract);
        this.canvas.removeEventListener("wheel", this.onInteract);
      };
      this.canvas.addEventListener("pointerdown", this.onInteract, { passive: true });
      this.canvas.addEventListener("wheel", this.onInteract, { passive: true });
    }

    if (options.interactive) {
      this.attachControls();
    }
  },

  attachControls() {
    const canvas = this.canvas;
    let dragging = false;
    let lastX = 0;
    let lastY = 0;

    this.onPointerDown = (event) => {
      dragging = true;
      lastX = event.clientX;
      lastY = event.clientY;
      canvas.setPointerCapture?.(event.pointerId);
    };

    this.onPointerMove = (event) => {
      if (!dragging) return;
      this.orbit((event.clientX - lastX) * 0.3, (event.clientY - lastY) * 0.3);
      lastX = event.clientX;
      lastY = event.clientY;
    };

    this.onPointerUp = () => {
      dragging = false;
    };

    this.onWheel = (event) => {
      event.preventDefault();
      this.zoom(event.deltaY > 0 ? 1.1 : 0.9);
    };

    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointercancel", this.onPointerUp);
    canvas.addEventListener("wheel", this.onWheel, { passive: false });
  },

  orbit(dx, dy) {
    const camera = this.camera;
    if (!camera || !this.orbitTarget) return;

    const position = camera.getPosition().clone().sub(this.orbitTarget);
    const radius = position.length();
    let azimuth = Math.atan2(position.x, position.z) - dx * 0.01;
    // Clamped short of the poles: exactly vertical makes lookAt's up vector
    // ambiguous and the view rolls unpredictably.
    let elevation = Math.asin(Math.min(1, Math.max(-1, position.y / radius))) - dy * 0.01;
    elevation = Math.min(1.5, Math.max(-1.5, elevation));

    const horizontal = radius * Math.cos(elevation);
    camera.setPosition(
      this.orbitTarget.x + horizontal * Math.sin(azimuth),
      this.orbitTarget.y + radius * Math.sin(elevation),
      this.orbitTarget.z + horizontal * Math.cos(azimuth)
    );
    camera.lookAt(this.orbitTarget);
  },

  zoom(factor) {
    const camera = this.camera;
    if (!camera || !this.orbitTarget) return;

    const offset = camera.getPosition().clone().sub(this.orbitTarget);
    const distance = Math.min(1e6, Math.max(0.05, offset.length() * factor));
    offset.normalize().mulScalar(distance);

    camera.setPosition(
      this.orbitTarget.x + offset.x,
      this.orbitTarget.y + offset.y,
      this.orbitTarget.z + offset.z
    );
    camera.lookAt(this.orbitTarget);
  },

  applySize(dprCap) {
    if (!this.canvas || !this.app) return;

    const rect = this.el.getBoundingClientRect();
    // A zero-sized container happens routinely — an element inside a collapsed
    // accordion, or measured before layout — and a zero-dimension backing
    // store is a WebGL error rather than an empty picture.
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, dprCap);

    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.app.resizeCanvas(this.canvas.width, this.canvas.height);
  },

  startLoop() {
    if (this.running || this.disposed || !this.app) return;
    this.running = true;

    let last = performance.now();

    const frame = (now) => {
      if (!this.running || this.disposed) return;

      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;

      if (this.autorotate) this.orbit(-12 * dt, 0);
      this.app.render();

      this.rafId = requestAnimationFrame(frame);
    };

    this.rafId = requestAnimationFrame(frame);
  },

  stopLoop() {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  },

  updateRunning() {
    if (this.visible && this.tabVisible) {
      this.startLoop();
    } else {
      this.stopLoop();
    }
  },

  setStatus(text) {
    const status = this.el.querySelector("[data-splat-status]");
    if (!status) return;

    if (text === null) {
      status.remove();
    } else {
      status.textContent = text;
    }
  },

  fail(error) {
    // Reported in the DOM as well as the console: a viewer that fails silently
    // is an empty box the visitor has no way to interpret, and the page author
    // has no way to notice.
    this.el.dataset.splatState = "error";
    this.setStatus("This 3D scan could not be loaded.");
    this.el.dispatchEvent(
      new CustomEvent("splat:error", { bubbles: true, detail: { error } })
    );
    console.error("[SplatViewer]", error);
  },

  dispose() {
    this.disposed = true;
    this.stopLoop();

    this.resizeObserver?.disconnect();
    this.intersectionObserver?.disconnect();
    this.resizeObserver = null;
    this.intersectionObserver = null;

    if (this.onVisibility) {
      document.removeEventListener("visibilitychange", this.onVisibility);
      this.onVisibility = null;
    }

    if (this.canvas) {
      this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
      this.canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
      this.canvas.removeEventListener("pointerdown", this.onPointerDown);
      this.canvas.removeEventListener("pointermove", this.onPointerMove);
      this.canvas.removeEventListener("pointerup", this.onPointerUp);
      this.canvas.removeEventListener("pointercancel", this.onPointerUp);
      this.canvas.removeEventListener("wheel", this.onWheel);
      this.canvas.removeEventListener("pointerdown", this.onInteract);
      this.canvas.removeEventListener("wheel", this.onInteract);
    }

    // Order matters: the asset holds GPU buffers that the app's registry owns,
    // so unloading it before destroying the app is what actually frees the
    // texture memory rather than orphaning it.
    if (this.asset && this.app) {
      this.app.assets.remove(this.asset);
      this.asset.unload();
    }

    this.app?.destroy();

    this.canvas?.remove();

    this.app = null;
    this.canvas = null;
    this.asset = null;
    this.entity = null;
    this.camera = null;
    this.orbitTarget = null;
  },
};

export default SplatViewer;
export { SplatViewer };
