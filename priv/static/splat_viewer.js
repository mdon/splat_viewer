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
 *
 * `app.start()` is deliberately never called: it would run PlayCanvas's own
 * tick loop alongside the one here, rendering every frame twice. The cost is
 * that the engine's `framerender` event never fires, so the streaming an
 * LOD or octree splat relies on never runs. A plain `.sog` is unaffected,
 * which is what this package targets; a streaming format would need the
 * engine's loop instead of this one.
 */

const DEFAULT_ENGINE_URL = "/assets/playcanvas.mjs";

// Keyed by URL. Sharing one promise across every viewer meant a second one
// pointed at a different engine silently received the first one's — and
// reported itself ready, having never fetched what it was told to.
const engines = new Map();

function loadEngine(url) {
  if (!engines.has(url)) {
    engines.set(
      url,
      import(/* @vite-ignore */ url).catch((error) => {
        // Dropped so a later mount can try again — a failure here is usually
        // a wrong path, and leaving it cached means correcting the path still
        // shows the old error until a full reload.
        engines.delete(url);
        throw error;
      })
    );
  }

  return engines.get(url);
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

// `pc.Color#fromString` is `parseInt(hex.replace("#","0x"), 16)`, so a
// three-digit hex renders as an unrelated colour and a named colour renders
// as black — silently, in both cases. Shorthand is expanded here and anything
// the engine cannot read falls back to the default rather than to blue.
function parseColour(pc, value) {
  const colour = new pc.Color();
  const expanded = expandHex(value);

  if (expanded) {
    colour.fromString(expanded);
  } else {
    colour.fromString("#111318");
  }

  return colour;
}

function expandHex(value) {
  if (typeof value !== "string") return null;

  const hex = value.trim();
  if (!/^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(hex)) return null;
  if (hex.length === 7 || hex.length === 9) return hex;

  // #rgb -> #rrggbb, #rgba -> #rrggbbaa
  return "#" + hex.slice(1).split("").map((c) => c + c).join("");
}

function webgpuOptions({ glslangUrl, twgslUrl }) {
  if (glslangUrl && twgslUrl) {
    return { deviceTypes: ["webgpu", "webgl2"], glslangUrl, twgslUrl };
  }

  return { deviceTypes: ["webgl2"] };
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
    // A monotonically increasing token rather than a boolean. `updated()` has
    // to tear down and rebuild, and with a flag it cleared the very thing the
    // old build's in-flight `await`s were watching — so the stale build kept
    // going, overwriting the new one's observers and canvas.
    this.build_token = 0;

    // data-load="click" waits for a deliberate tap before fetching anything
    // — the engine plus a real scan is easily ten megabytes, which is not a
    // decision to make for someone on mobile data.
    if (this.el.dataset.load === "click") {
      this.el.dataset.splatState = "idle";
      this.armLoadButton();
      return;
    }

    this.el.dataset.splatState = "loading";
    this.start();
  },

  armLoadButton() {
    this.setStatus(null);

    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("data-splat-load", "");
    button.textContent = this.el.dataset.loadLabel || "Load 3D scan";
    // Present but unstyled-looking is a dead demo; opinionated inline
    // styling keeps it visible on any host, and the data-splat-load
    // attribute is the override point for hosts that want their own look.
    button.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;display:flex;" +
      "align-items:center;justify-content:center;background:transparent;" +
      "border:0;cursor:pointer;font:inherit;color:#cfd6e4;font-size:1rem;";

    this.onLoadClick = () => {
      this.disarmLoadButton();
      this.el.dataset.splatState = "loading";
      this.setStatus("Loading 3D scan…");
      this.start();
    };
    button.addEventListener("click", this.onLoadClick);
    this.loadButton = button;
    this.el.appendChild(button);
  },

  disarmLoadButton() {
    if (!this.loadButton) return;
    this.loadButton.removeEventListener("click", this.onLoadClick);
    if (this.loadButton.parentNode === this.el) this.el.removeChild(this.loadButton);
    this.loadButton = null;
    this.onLoadClick = null;
  },

  destroyed() {
    this.dispose();
  },

  // A LiveView patch can replace the element's attributes without remounting
  // the hook. Only src is worth acting on — the others are read at build time
  // and changing them would mean rebuilding the scene anyway.
  updated() {
    const src = this.el.dataset.src;

    if (src && src !== this.currentSrc) {
      this.dispose();
      this.start();
    }
  },

  async start() {
    const el = this.el;
    const token = ++this.build_token;

    this.currentSrc = el.dataset.src;
    el.dataset.splatState = "loading";

    const options = {
      src: el.dataset.src,
      camera: parseCamera(el),
      autorotate: boolAttr(el, "autorotate", false),
      // "orbit" circles the camera around the target — right for inspecting
      // an object. "look" is first-person: dragging turns the camera in
      // place (the pointer leads the view) and the wheel walks forward or
      // back — right for standing inside a scanned room, where orbiting
      // around a pivot pans the view opposite to the drag.
      cameraMode: el.dataset.cameraMode === "look" ? "look" : "orbit",
      // Degrees per second. The default suits an object on a turntable; an
      // interior wants something far gentler — at 12 an inside-the-room
      // orbit reads as a pan, not an ambience.
      autorotateSpeed: numAttr(el, "autorotateSpeed", 12),
      background: el.dataset.background || "#111318",
      dprCap: numAttr(el, "dprCap", 2),
      pauseOffscreen: boolAttr(el, "pauseOffscreen", true),
      interactive: boolAttr(el, "interactive", true),
      glslangUrl: el.dataset.glslangUrl || window.SPLAT_VIEWER_GLSLANG_URL,
      twgslUrl: el.dataset.twgslUrl || window.SPLAT_VIEWER_TWGSL_URL,
    };

    const engineUrl =
      el.dataset.engineUrl || window.SPLAT_VIEWER_ENGINE_URL || DEFAULT_ENGINE_URL;

    try {
      const pc = await loadEngine(engineUrl);

      // The hook can be destroyed, or asked to rebuild, while the engine is
      // still downloading. Every await below is a place this build may have
      // been superseded, and building a renderer into a detached node leaks
      // it with nothing left to call destroyed().
      if (token !== this.build_token) return;

      await this.build(pc, options, token);
    } catch (error) {
      // A rejection arriving after teardown must not write state onto an
      // element that is no longer ours.
      if (token === this.build_token) this.fail(error);
    }
  },

  async build(pc, options, token) {
    const canvas = document.createElement("canvas");
    // Corner rounding needs BOTH of these. border-radius:inherit covers the
    // ordinary case (and must live inside this cssText — a first version
    // set it as a property one line earlier and the wholesale assignment
    // wiped it). The mask covers the case that survived that fix:
    // Firefox/WebRender promotes a large-enough continuously-presenting
    // canvas to a compositor surface drawn OUTSIDE the CSS clip tree, and
    // its clips are axis-aligned rects — the radii are dropped. An idle
    // canvas gets snapshotted back into the clipped tree (why loading
    // states round and live renders go square), and small canvases stay
    // under the promotion threshold (why probes kept rounding).
    //
    // Measured on Firefox/macOS with a six-variant probe in the promoted
    // regime: clip-path does NOT help, opacity 0.999 does NOT help; a
    // trivial full-opaque mask is the one property that forces the canvas
    // back into normal compositing, where the border-radius then simply
    // applies. The mask paints nothing itself — its only job is
    // de-promotion — and is gated on the container actually being rounded
    // so square viewers keep the fast overlay path. Reported upstream as
    // https://bugzilla.mozilla.org/show_bug.cgi?id=2068303 — revisit this
    // workaround when that bug is RESOLVED FIXED.
    canvas.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;display:block;border-radius:inherit;";

    const containerRadius = getComputedStyle(this.el).borderRadius;
    if (containerRadius && containerRadius !== "0px") {
      canvas.style.maskImage = "linear-gradient(#fff,#fff)";
      canvas.style.webkitMaskImage = "linear-gradient(#fff,#fff)";
    }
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
      // Only from context-lost: an error state is not something a restored
      // context fixes, and claiming otherwise hides it.
      if (this.el.dataset.splatState !== "context-lost") return;

      this.el.dataset.splatState = "ready";
      this.setStatus(null);
      // updateRunning, not startLoop — the element may still be scrolled out
      // of view, and resuming there burns a battery on nothing.
      this.updateRunning();
    };

    canvas.addEventListener("webglcontextlost", this.onContextLost, false);
    canvas.addEventListener("webglcontextrestored", this.onContextRestored, false);

    const app = new pc.AppBase(canvas);

    // WebGL2 by default, not WebGPU.
    //
    // PlayCanvas's WebGPU backend needs `glslangUrl` and `twgslUrl` — two
    // shader-compiler assets this package does not ship and has no business
    // guessing the location of. Asking for WebGPU without them means every
    // mount, in every browser with a partial WebGPU stack, logs a TypeError
    // to the console before quietly falling back. It works, and it is noise
    // in somebody else's console on a page they did not write.
    //
    // Supply both URLs to opt in; the order then puts WebGPU first.
    const device = await pc.createGraphicsDevice(canvas, {
      ...webgpuOptions(options),
      antialias: false,
    });

    if (token !== this.build_token) {
      device.destroy();
      return;
    }

    // Without a working WebGL2 or WebGPU device, createGraphicsDevice falls
    // back to a null device that renders nothing and reports no error — so
    // the viewer would sit at "ready" showing an empty box, which is the
    // failure this file exists to avoid.
    if (device.deviceType === "null" || device.isNull) {
      device.destroy();
      throw new Error("this browser has neither WebGL2 nor WebGPU");
    }

    const appOptions = new pc.AppOptions();
    appOptions.graphicsDevice = device;
    appOptions.componentSystems = [pc.GSplatComponentSystem, pc.CameraComponentSystem];
    // TextureHandler is not optional: a .sog stores its gaussian data as
    // WebP images inside a zip, and without the handler the asset still
    // fires "load" (a GSplatSogResource exists) and then renders NOTHING —
    // no error, no rejected promise, state "ready", an empty box. Verified
    // pixel-for-pixel against apartment.sog. A .ply never touches textures,
    // which is why a ply-only test suite cannot see this.
    appOptions.resourceHandlers = [pc.TextureHandler, pc.GSplatHandler];
    app.init(appOptions);

    // Assigned only after init(). AppBase#destroy() reads
    // this.graphicsDevice.canvas straight away, so an app stored before init
    // throws from dispose() — and the throw aborts the rest of the teardown,
    // leaking the canvas it never got to remove.
    this.app = app;

    app.setCanvasFillMode(pc.FILLMODE_NONE);
    app.setCanvasResolution(pc.RESOLUTION_AUTO);

    // The engine owns the ratio. Writing a DPR-multiplied size into
    // resizeCanvas instead sets the canvas's *CSS* size to the backing-store
    // number, so on any HiDPI screen the element overflows its own container
    // and the visitor sees a cropped corner of the scene.
    device.maxPixelRatio = options.dprCap;
    this.applySize(options.dprCap);

    // The app must be named explicitly. `new pc.Entity(name)` falls back to a
    // module-global set by the most recent AppBase constructor, so two viewers
    // mounting in the same tick give the first one's entities to the second
    // one's app — and addComponent then returns null against systems that do
    // not exist yet.
    const camera = new pc.Entity("camera", app);
    camera.addComponent("camera", {
      clearColor: parseColour(pc, options.background),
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

    if (token !== this.build_token) return;

    const entity = new pc.Entity("splat", app);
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

    // `gsplat.instance` is null whenever the component is in unified mode,
    // which is the default in PlayCanvas 2.x — so reaching through it always
    // gave undefined, and this fallback silently framed the origin at radius
    // one no matter where the scene actually was.
    const aabb =
      this.entity.gsplat?.customAabb ||
      this.asset?.resource?.aabb ||
      this.entity.gsplat?.instance?.meshInstance?.aabb;

    const centre = aabb ? aabb.center : new pc.Vec3(0, 0, 0);
    const radius = aabb ? Math.max(aabb.halfExtents.length(), 1e-6) : 1;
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
      // Assumed visible until the observer says otherwise. It fires on
      // observe in a real browser, so this self-corrects within a frame — but
      // leaving it undefined means anything routed through updateRunning()
      // refuses to start until then, which is a scene that never appears.
      this.visible = true;
      this.tabVisible = document.visibilityState === "visible";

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
    } else {
      this.visible = true;
      this.tabVisible = true;
    }

    this.cameraMode = options.cameraMode;

    if (options.autorotate) {
      this.autorotate = true;
      this.autorotateSpeed = options.autorotateSpeed;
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
      this.rotateBy((event.clientX - lastX) * 0.3, (event.clientY - lastY) * 0.3);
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

    // A camera sitting exactly on its target has no orbit to speak of, and
    // dividing by zero here produces a NaN that `Math.min`/`Math.max` pass
    // straight through — after which the camera is NaN forever and no further
    // drag or zoom recovers it.
    if (!(radius > 1e-9)) return;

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

  // orbit's dual: the target rotates around the camera, so dragging turns
  // the view in place and the pointer leads it — drag right, look right.
  // Same degenerate-camera guards as orbit, for the same reasons.
  look(dx, dy) {
    const camera = this.camera;
    if (!camera || !this.orbitTarget) return;

    const position = camera.getPosition();
    const dir = this.orbitTarget.clone().sub(position);
    const radius = dir.length();

    if (!(radius > 1e-9)) return;

    const azimuth = Math.atan2(dir.x, dir.z) - dx * 0.005;
    let elevation = Math.asin(Math.min(1, Math.max(-1, dir.y / radius))) - dy * 0.005;
    elevation = Math.min(1.5, Math.max(-1.5, elevation));

    const horizontal = radius * Math.cos(elevation);
    this.orbitTarget.set(
      position.x + horizontal * Math.sin(azimuth),
      position.y + radius * Math.sin(elevation),
      position.z + horizontal * Math.cos(azimuth)
    );
    camera.lookAt(this.orbitTarget);
  },

  rotateBy(dx, dy) {
    if (this.cameraMode === "look") {
      this.look(dx, dy);
    } else {
      this.orbit(dx, dy);
    }
  },

  zoom(factor) {
    const camera = this.camera;
    if (!camera || !this.orbitTarget) return;

    if (this.cameraMode === "look") {
      // Walking, not zooming: step the camera (and its target with it)
      // along the view direction. factor < 1 is wheel-forward.
      const dir = this.orbitTarget.clone().sub(camera.getPosition());
      if (!(dir.length() > 1e-9)) return;
      dir.normalize().mulScalar((1 - factor) * 5);
      const position = camera.getPosition();
      camera.setPosition(position.x + dir.x, position.y + dir.y, position.z + dir.z);
      this.orbitTarget.add(dir);
      camera.lookAt(this.orbitTarget);
      return;
    }

    const offset = camera.getPosition().clone().sub(this.orbitTarget);
    if (!(offset.length() > 1e-9)) return;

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

    // Nothing to do, and doing it anyway is expensive: the engine writes
    // canvas.width, which reallocates and clears the drawing buffer every
    // time. A drag-resize fires this observer continuously.
    if (this.cssWidth === width && this.cssHeight === height) return;

    this.cssWidth = width;
    this.cssHeight = height;

    // **CSS pixels.** `AppBase#resizeCanvas` sets canvas.style.width/height,
    // and multiplies by the device's own maxPixelRatio to get the backing
    // store. Passing a DPR-multiplied number here sets the element's CSS size
    // to the backing-store number instead — so on any HiDPI screen the canvas
    // overflows a container with overflow:hidden and the visitor sees the
    // top-left corner of the scene, upscaled.
    if (this.app.graphicsDevice) {
      this.app.graphicsDevice.maxPixelRatio = Math.min(
        window.devicePixelRatio || 1,
        dprCap
      );
    }

    this.app.resizeCanvas(width, height);
  },

  startLoop() {
    if (this.running || this.disposed || !this.app) return;
    this.running = true;

    let last = performance.now();

    const frame = (now) => {
      if (!this.running || this.disposed) return;

      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;

      if (this.autorotate) this.rotateBy(-this.autorotateSpeed * dt, 0);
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

  // Hidden, never removed. Removing it meant every later message — the
  // context-lost notice, a failed rebuild — had nowhere to go, and
  // phx-update="ignore" means LiveView will not put it back. The result was
  // a silent grey box, which is the exact failure this is here to prevent.
  setStatus(text) {
    const status = this.el.querySelector("[data-splat-status]");
    if (!status) return;

    if (text === null) {
      status.hidden = true;
      status.textContent = "";
    } else {
      status.hidden = false;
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
    this.disarmLoadButton();
    // Bumped so any in-flight build sees itself superseded and stops.
    this.build_token = (this.build_token || 0) + 1;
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
    //
    // Wrapped because a throw part way through teardown is worse than the
    // thing it is reporting: it would skip removing the canvas, leaving the
    // element it was mounted in holding a dead one.
    try {
      if (this.asset && this.app) {
        this.app.assets.remove(this.asset);
        this.asset.unload();
      }

      this.app?.destroy();
    } catch (error) {
      console.error("[SplatViewer] teardown", error);
    }

    this.canvas?.remove();

    this.app = null;
    this.canvas = null;
    this.asset = null;
    this.entity = null;
    this.camera = null;
    this.orbitTarget = null;
    this.cssWidth = null;
    this.cssHeight = null;
  },
};

export default SplatViewer;
export { SplatViewer };
