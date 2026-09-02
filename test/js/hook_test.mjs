/**
 * Lifecycle tests for the SplatViewer hook.
 *
 * The hook's whole reason to exist is teardown, resizing, pausing and context
 * loss — the things that go wrong slowly, in production, on somebody's phone.
 * A comment claiming the renderer is disposed is not evidence that it is, so
 * this runs the real hook against a stub DOM and a stub engine and checks what
 * it actually did.
 *
 * Node only, no browser and no dependencies: everything the hook touches is
 * stubbed here.
 *
 *     node test/js/hook_test.mjs
 */

import assert from "node:assert/strict";

// --- a DOM, in as much detail as the hook actually uses -------------------

class StubEventTarget {
  constructor() {
    this.listeners = new Map();
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(event) {
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
    return true;
  }

  /** Total listeners still attached — how a leak shows up. */
  listenerCount() {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

class StubElement extends StubEventTarget {
  constructor(tag = "div") {
    super();
    this.tagName = tag.toUpperCase();
    this.dataset = {};
    this.style = { cssText: "" };
    this.children = [];
    this.parent = null;
    this.width = 0;
    this.height = 0;
  }

  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    this.children = this.children.filter((c) => c !== child);
    if (child.parent === this) child.parent = null;
    return child;
  }

  // Models the real thing far enough to matter: data-* attributes mirror
  // into dataset, since querySelector here matches on dataset keys.
  setAttribute(name, value) {
    if (name.startsWith("data-")) {
      const key = name
        .slice(5)
        .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[key] = value;
    }
  }

  remove() {
    if (this.parent) {
      this.parent.children = this.parent.children.filter((c) => c !== this);
      this.parent = null;
    }
  }

  querySelector(selector) {
    const key = selector.replace(/[[\]]/g, "");
    const match = (el) => el.dataset && key in dataAttrNames(el.dataset);
    for (const child of this.children) {
      if (match(child)) return child;
      const nested = child.querySelector?.(selector);
      if (nested) return nested;
    }
    return null;
  }

  getBoundingClientRect() {
    return { width: this.rectWidth ?? 800, height: this.rectHeight ?? 450 };
  }

  setPointerCapture() {}
}

/** `splatStatus` -> `data-splat-status`, the form a selector uses. */
function dataAttrNames(dataset) {
  const out = {};
  for (const key of Object.keys(dataset)) {
    out["data-" + key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())] = dataset[key];
  }
  return out;
}

const observers = { resize: [], intersection: [] };

class StubObserver {
  constructor(callback, kind) {
    this.callback = callback;
    this.disconnected = false;
    observers[kind].push(this);
  }

  observe() {}

  disconnect() {
    this.disconnected = true;
  }
}

// --- a rendering engine, stubbed just far enough --------------------------

const engine = { destroyed: 0, assetsUnloaded: 0, renders: 0 };

class Vec3 {
  constructor(x = 0, y = 0, z = 0) {
    Object.assign(this, { x, y, z });
  }
  clone() {
    return new Vec3(this.x, this.y, this.z);
  }
  sub(v) {
    return new Vec3(this.x - v.x, this.y - v.y, this.z - v.z);
  }
  length() {
    return Math.hypot(this.x, this.y, this.z);
  }
  normalize() {
    const l = this.length() || 1;
    return Object.assign(this, { x: this.x / l, y: this.y / l, z: this.z / l });
  }
  mulScalar(s) {
    return Object.assign(this, { x: this.x * s, y: this.y * s, z: this.z * s });
  }
  // Mutating, returning this — the real pc.Vec3 semantics.
  set(x, y, z) {
    return Object.assign(this, { x, y, z });
  }
  add(v) {
    return Object.assign(this, { x: this.x + v.x, y: this.y + v.y, z: this.z + v.z });
  }
}

// Set by the AppBase constructor, exactly as the real engine does, so that
// an entity built without an explicit app picks up whichever app was
// constructed most recently — the bug that broke the first of two viewers on
// a page.
let currentApp = null;

class StubEntity {
  constructor(name, app) {
    this.name = name;
    this.app = app || currentApp;
    this.position = new Vec3();
    this.lookedAt = null;
    this.children = [];
  }
  addComponent(type, options) {
    // Mirrors the real engine closely enough to matter: a component added
    // against an app whose systems are not ready comes back null.
    if (!this.app || !this.app.systemsReady) {
      this[type] = null;
      return null;
    }

    this[type] = { ...options, instance: null, customAabb: this.customAabb };
    return this[type];
  }
  addChild(child) {
    this.children.push(child);
  }
  setPosition(x, y, z) {
    this.position = new Vec3(x, y, z);
  }
  getPosition() {
    return this.position;
  }
  lookAt(target) {
    this.lookedAt = target.x !== undefined ? target.clone() : target;
  }
}

class StubAsset extends StubEventTarget {
  constructor(name, type, file) {
    super();
    Object.assign(this, { name, type, file });
    this.handlers = {};
  }
  once(type, fn) {
    this.handlers[type] = fn;
  }
  unload() {
    engine.assetsUnloaded += 1;
  }
}

function makeEngine({ failLoad = false } = {}) {
  return {
    AppBase: class {
      constructor(canvas) {
        this.canvas = canvas;
        currentApp = this;
        this.root = new StubEntity("root", this);
        this.assets = {
          added: [],
          add(asset) {
            this.added.push(asset);
          },
          load(asset) {
            queueMicrotask(() =>
              failLoad
                ? asset.handlers.error?.(new Error("could not load"))
                : asset.handlers.load?.(asset)
            );
          },
          remove(asset) {
            this.added = this.added.filter((a) => a !== asset);
          },
        };
        this.destroyed = false;
      }
      init(options) {
        this.graphicsDevice = options.graphicsDevice;
        this.initOptions = options;
        this.systemsReady = true;
      }
      setCanvasFillMode() {}
      setCanvasResolution() {}
      // Models the real AppBase#resizeCanvas: the arguments are **CSS**
      // pixels, it sets canvas.style.width/height from them, and the backing
      // store is those multiplied by the device's own maxPixelRatio.
      //
      // The previous stub just recorded the numbers, which is exactly why a
      // test asserting "the device pixel ratio is capped" passed while the
      // real engine was overflowing the container.
      resizeCanvas(w, h) {
        this.lastResize = { w, h };
        this.canvas.style.width = w + "px";
        this.canvas.style.height = h + "px";

        const ratio = this.graphicsDevice ? this.graphicsDevice.maxPixelRatio : 1;
        this.canvas.width = Math.round(w * ratio);
        this.canvas.height = Math.round(h * ratio);
      }
      render() {
        engine.renders += 1;
      }
      destroy() {
        // The real AppBase#destroy() starts with `this.graphicsDevice.canvas`,
        // so destroying an app that was never init'd throws. The old stub
        // could not, which hid a leak on teardown-during-load.
        if (!this.graphicsDevice) {
          throw new TypeError("Cannot read properties of undefined (reading 'canvas')");
        }

        this.destroyed = true;
        engine.destroyed += 1;
      }
    },
    AppOptions: class {},
    GSplatComponentSystem: class {},
    CameraComponentSystem: class {},
    GSplatHandler: class {},
    TextureHandler: class {},
    Entity: StubEntity,
    Asset: StubAsset,
    Vec3,
    Color: class {
      fromString(s) {
        this.value = s;
        return this;
      }
    },
    TONEMAP_ACES: "aces",
    FILLMODE_NONE: "none",
    RESOLUTION_AUTO: "auto",
    createGraphicsDevice: async (_canvas, deviceOptions) => ({
      deviceType: "webgl2",
      maxPixelRatio: 1,
      requestedOptions: deviceOptions,
      destroy() {},
    }),
  };
}

// --- harness --------------------------------------------------------------

let currentEngine = makeEngine();

// A set per type, not one function per type. The previous stub silently
// collapsed duplicates, so a test asserting "a visibilitychange listener
// leaked" could not have detected two of them.
globalThis.document = {
  visibilityState: "visible",
  createElement: (tag) => new StubElement(tag),
  addEventListener(type, fn) {
    ((this._l ??= {})[type] ??= new Set()).add(fn);
  },
  removeEventListener(type, fn) {
    this._l?.[type]?.delete(fn);
  },
  listenerCount() {
    return Object.values(this._l ?? {}).reduce((total, set) => total + set.size, 0);
  },
};

globalThis.window = { devicePixelRatio: 3 };
globalThis.ResizeObserver = class extends StubObserver {
  constructor(cb) {
    super(cb, "resize");
  }
};
globalThis.IntersectionObserver = class extends StubObserver {
  constructor(cb) {
    super(cb, "intersection");
  }
};
globalThis.performance = { now: () => Date.now() };
globalThis.getComputedStyle = (el) => ({
  borderRadius: (el.style && el.style.borderRadius) || "0px",
});
globalThis.CustomEvent = class {
  constructor(type, init = {}) {
    Object.assign(this, { type, ...init });
  }
};

let frames = [];
globalThis.requestAnimationFrame = (fn) => {
  frames.push(fn);
  return frames.length;
};
globalThis.cancelAnimationFrame = (id) => {
  frames[id - 1] = null;
};

// The hook imports the engine by URL. Intercepting that is the one piece of
// indirection this harness needs, and it is why the hook takes the URL from a
// data attribute rather than hard-coding an import.
const originalError = console.error;
console.error = () => {};

const source = await import("node:fs").then(({ readFileSync }) =>
  readFileSync(new URL("../../priv/static/splat_viewer.js", import.meta.url), "utf8")
);

// Replace the dynamic import with the stub, since Node cannot import a URL path.
const patched = source.replace(
  "import(/* @vite-ignore */ url)",
  "Promise.resolve(globalThis.__ENGINE__)"
);

// A fresh module per test. The hook memoises the engine promise at module
// scope deliberately — two viewers on a page must not each fetch two
// megabytes — so a test that needs a different engine needs a different
// module instance, and the trailing comment is what stops Node serving the
// same data: URL from its cache.
let moduleCounter = 0;

async function freshHook() {
  moduleCounter += 1;
  const withSalt = patched + `\n// instance ${moduleCounter}\n`;
  const module = await import(
    "data:text/javascript;base64," + Buffer.from(withSalt).toString("base64")
  );
  return module.default;
}

let SplatViewer = await freshHook();

function makeHook(dataset = {}) {
  const el = new StubElement("div");
  el.dataset = { src: "/scans/room.sog", ...dataset };

  const hook = Object.create(SplatViewer);
  hook.el = el;
  return hook;
}

async function settle() {
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
}

function runFrame() {
  const pending = frames.filter(Boolean);
  frames = [];
  pending.forEach((fn) => fn(performance.now()));
}

async function reset() {
  SplatViewer = await freshHook();
  document._l = {};
  document.visibilityState = "visible";
  currentEngine = makeEngine();
  globalThis.__ENGINE__ = currentEngine;
  engine.destroyed = 0;
  engine.assetsUnloaded = 0;
  engine.renders = 0;
  observers.resize = [];
  observers.intersection = [];
  frames = [];
}

// --- the tests ------------------------------------------------------------

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// The list itself is the contract: a .sog stores its gaussians as WebP
// images inside a zip, and against the real engine a missing TextureHandler
// still fires the asset's "load" event and then renders nothing at all —
// state "ready", an empty box, no error anywhere (verified pixel-for-pixel
// against apartment.sog, PlayCanvas 2.21.4). The outcome is only observable
// with the real engine, so this pins the handler list that produced it.
// Nothing is fetched until the visitor asks: no engine import, no asset
// request, state "idle" with a visible button. The click starts the normal
// build, and teardown while armed must not leave the listener behind.
test("load=click defers everything until the button is pressed", async () => {
  const hook = makeHook({ load: "click", loadLabel: "Load it (7 MB)" });
  hook.mounted();
  await settle();

  assert.equal(hook.el.dataset.splatState, "idle");
  const button = hook.loadButton;
  assert.ok(button, "load button missing");
  assert.equal(button.textContent, "Load it (7 MB)");
  assert.equal(hook.app, undefined, "engine must not boot before the click");

  for (const fn of button.listeners.get("click")) fn();
  await settle();

  assert.equal(hook.el.dataset.splatState, "ready");
  assert.equal(hook.loadButton, null, "button must be gone after loading");
});

// The radius must survive the wholesale cssText assignment that sizes the
// canvas — a first fix set it as a property one line earlier and was wiped.
test("the canvas inherits the container's corner rounding", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  assert.ok(
    hook.canvas.style.cssText.includes("border-radius:inherit"),
    "canvas cssText must carry border-radius:inherit"
  );
});

// border-radius alone is not enough: Firefox promotes a large
// continuously-rendering canvas to a compositor surface whose corners
// ignore it (computed styles correct, paint square). Measured against a
// six-variant probe: clip-path and opacity<1 do NOT de-promote; a trivial
// opaque mask is the one property that does.
test("a rounded container gets the de-promoting mask", async () => {
  const hook = makeHook();
  hook.el.style.borderRadius = "12px";
  hook.mounted();
  await settle();

  assert.equal(hook.canvas.style.maskImage, "linear-gradient(#fff,#fff)");

  const square = makeHook();
  square.mounted();
  await settle();
  assert.ok(!square.canvas.style.maskImage, "no mask on a square container");
});

// look mode is orbit's dual: dragging turns the camera in place. The
// camera must not move, the view direction must — and the pointer leads it
// (drag right = look right), which is the whole point: orbiting around a
// close-forward pivot pans the view opposite the drag.
test("look mode turns in place, pointer leading the view", async () => {
  const hook = makeHook({
    cameraMode: "look",
    camera: JSON.stringify({ position: [0, 0, 0], target: [0, 0, 1], fov: 50 }),
  });
  hook.mounted();
  await settle();

  const before = hook.camera.getPosition().clone();
  hook.rotateBy(40, 0); // drag right
  assert.deepEqual(hook.camera.getPosition(), before, "camera must not move");
  assert.ok(hook.orbitTarget.x < 0, "drag right must look right (forward +z, right is -x)");

  // wheel walks instead of zooming: position moves along the view direction
  hook.zoom(0.9);
  assert.notDeepEqual(hook.camera.getPosition(), before, "wheel must walk the camera");
});

// Speed is per-element because 12°/s (an object on a turntable) sweeps an
// interior scan's camera through a wall within seconds.
test("autorotate speed comes from the element, defaulting to 12", async () => {
  const hook = makeHook({ autorotate: "true", autorotateSpeed: "4" });
  hook.mounted();
  await settle();
  assert.equal(hook.autorotateSpeed, 4);

  const plain = makeHook({ autorotate: "true" });
  plain.mounted();
  await settle();
  assert.equal(plain.autorotateSpeed, 12);
});

test("the resource handlers include the texture handler a .sog decode needs", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  const pc = globalThis.__ENGINE__;
  const handlers = hook.app.initOptions.resourceHandlers;
  assert.ok(handlers.includes(pc.TextureHandler), "TextureHandler missing");
  assert.ok(handlers.includes(pc.GSplatHandler), "GSplatHandler missing");
});

test("mounting builds a canvas and reaches the ready state", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  assert.equal(hook.el.dataset.splatState, "ready");
  assert.equal(hook.el.children.length, 1, "the canvas should be the only child left");
  assert.equal(hook.el.children[0].tagName, "CANVAS");
});

// Hidden rather than removed. Removing it left nowhere for a later message
// to go — the context-lost notice, a failed rebuild — and phx-update="ignore"
// means LiveView will not put it back. The visitor got a silent grey box.
test("the loading status is hidden once ready, not removed", async () => {
  const hook = makeHook();
  const status = new StubElement("div");
  status.dataset.splatStatus = "";
  hook.el.appendChild(status);

  hook.mounted();
  await settle();

  assert.notEqual(status.parent, null, "the status element must stay in the DOM");
  assert.equal(status.hidden, true);
  assert.equal(status.textContent, "");
});

test("a later message can still reach the status element", async () => {
  const hook = makeHook();
  const status = new StubElement("div");
  status.dataset.splatStatus = "";
  hook.el.appendChild(status);

  hook.mounted();
  await settle();

  hook.canvas.dispatchEvent({ type: "webglcontextlost", preventDefault: () => {} });

  assert.equal(status.hidden, false);
  assert.match(status.textContent, /restoring/i);
});

// `new pc.Entity(name)` falls back to a module-global set by the most recent
// AppBase constructor, so two viewers mounting in the same tick gave the
// first one's entities to the second one's app — and addComponent returned
// null against systems that did not exist yet.
test("two viewers mounting together do not steal each other's app", async () => {
  const a = makeHook({ src: "/a.sog" });
  const b = makeHook({ src: "/b.sog" });

  a.mounted();
  b.mounted();
  await settle();

  assert.equal(a.el.dataset.splatState, "ready", "the first viewer failed");
  assert.equal(b.el.dataset.splatState, "ready", "the second viewer failed");
  assert.notEqual(a.app, b.app, "both viewers share one app");
  assert.equal(a.camera.app, a.app, "the first viewer's camera belongs to the wrong app");
  assert.equal(b.camera.app, b.app, "the second viewer's camera belongs to the wrong app");
});

// resizeCanvas takes CSS pixels and multiplies by the device's own ratio.
// Passing it a DPR-multiplied number set the canvas's CSS size to the
// backing-store number, so on a HiDPI screen the canvas overflowed a
// container with overflow:hidden and showed a cropped corner.
test("the canvas never grows past its container's CSS size", async () => {
  const hook = makeHook({ dprCap: "2" });
  hook.mounted();
  await settle();

  assert.equal(hook.canvas.style.width, "800px", "the canvas overflows its container");
  assert.equal(hook.canvas.style.height, "450px");
  // devicePixelRatio is 3 in this harness, capped at 2.
  assert.equal(hook.app.graphicsDevice.maxPixelRatio, 2);
  assert.equal(hook.canvas.width, 1600, "the backing store did not get the capped ratio");
});

// Writing canvas.width reallocates and clears the drawing buffer every time,
// and a drag-resize fires the observer continuously.
test("an unchanged size does not reallocate the drawing buffer", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  const before = hook.app.lastResize;
  hook.app.lastResize = null;

  observers.resize.forEach((o) => o.callback());
  observers.resize.forEach((o) => o.callback());

  assert.equal(hook.app.lastResize, null, "it resized despite nothing changing");
  assert.notEqual(before, null);
});

// AppBase#destroy() reads graphicsDevice.canvas immediately, so an app stored
// before init() throws — and the throw aborted teardown before the canvas
// could be removed.
test("teardown during load does not leak the canvas", async () => {
  const hook = makeHook();
  hook.mounted();
  hook.destroyed();
  await settle();

  assert.equal(hook.canvas, null, "the canvas was left behind");
  assert.equal(hook.el.children.filter((c) => c.tagName === "CANVAS").length, 0);
});

// A camera sitting exactly on its target has a radius of zero, and Math.min
// and Math.max pass a NaN straight through — after which no drag or zoom
// recovers it.
test("a degenerate camera cannot be dragged into NaN", async () => {
  const hook = makeHook({
    camera: JSON.stringify({ position: [0, 0, 0], target: [0, 0, 0] }),
  });
  hook.mounted();
  await settle();

  hook.orbit(10, 10);
  hook.zoom(1.1);

  const { x, y, z } = hook.camera.getPosition();
  assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z), `got ${x},${y},${z}`);
});

// The engine cache was keyed on nothing, so a second viewer pointed at a
// different engine silently received the first one's and reported ready.
// Asking for WebGPU without glslangUrl and twgslUrl makes PlayCanvas log a
// TypeError on every mount before falling back — noise in somebody else's
// console, on a page they did not write.
test("WebGPU is not requested without the shader compilers it needs", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  const requested = hook.app.graphicsDevice.requestedOptions;

  assert.deepEqual(requested.deviceTypes, ["webgl2"]);
  assert.equal(requested.glslangUrl, undefined);
});

test("supplying both shader URLs opts WebGPU back in", async () => {
  const hook = makeHook({ glslangUrl: "/a/glslang.js", twgslUrl: "/a/twgsl.js" });
  hook.mounted();
  await settle();

  const requested = hook.app.graphicsDevice.requestedOptions;

  assert.deepEqual(requested.deviceTypes, ["webgpu", "webgl2"]);
  assert.equal(requested.glslangUrl, "/a/glslang.js");
  assert.equal(requested.twgslUrl, "/a/twgsl.js");
});

test("one shader URL without the other does not request WebGPU", async () => {
  const hook = makeHook({ glslangUrl: "/a/glslang.js" });
  hook.mounted();
  await settle();

  assert.deepEqual(hook.app.graphicsDevice.requestedOptions.deviceTypes, ["webgl2"]);
});

test("a different engine URL is not served the first one's engine", async () => {
  const first = makeHook({ src: "/a.sog" });
  first.mounted();
  await settle();
  assert.equal(first.el.dataset.splatState, "ready");

  // A URL the harness's import shim resolves to nothing usable.
  globalThis.__ENGINE__ = undefined;
  const second = makeHook({ src: "/b.sog", engineUrl: "/missing-engine.mjs" });
  second.mounted();
  await settle();

  assert.equal(second.el.dataset.splatState, "error", "it silently reused the cached engine");
});

// The claim the whole package rests on: navigating away must not leak a
// renderer, its GPU buffers, its observers or its listeners.
test("destroyed() disposes everything it created", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  const canvas = hook.canvas;
  assert.ok(canvas.listenerCount() > 0, "the canvas should have listeners while alive");

  hook.destroyed();

  assert.equal(engine.destroyed, 1, "the app was not destroyed");
  assert.equal(engine.assetsUnloaded, 1, "the splat asset's GPU memory was not released");
  assert.equal(canvas.listenerCount(), 0, "canvas listeners leaked");
  assert.equal(canvas.parent, null, "the canvas was left in the DOM");
  assert.ok(
    observers.resize.every((o) => o.disconnected),
    "a ResizeObserver leaked"
  );
  assert.ok(
    observers.intersection.every((o) => o.disconnected),
    "an IntersectionObserver leaked"
  );
  assert.equal(document.listenerCount(), 0, "a visibilitychange listener leaked");
});

test("the frame loop stops on destroy", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  runFrame();
  const before = engine.renders;
  assert.ok(before > 0, "it should have rendered at least once");

  hook.destroyed();
  runFrame();

  assert.equal(engine.renders, before, "it kept rendering after being destroyed");
});

// Being destroyed while the engine or the asset is still downloading is
// routine — a visitor who navigates away quickly — and building into a
// detached element leaks it with nothing left to call destroyed().
test("being destroyed mid-load does not build anything", async () => {
  const hook = makeHook();
  hook.mounted();
  hook.destroyed();
  await settle();

  assert.equal(hook.app, null, "an app was built after disposal");
  assert.equal(engine.renders, 0);
});

test("the device pixel ratio is capped", async () => {
  const hook = makeHook({ dprCap: "2" });
  hook.mounted();
  await settle();

  // The stub reports devicePixelRatio 3 on an 800x450 element.
  assert.equal(hook.canvas.width, 1600, "the cap was not applied");
  assert.equal(hook.canvas.height, 900);
});

test("a zero-sized container does not produce a zero-dimension canvas", async () => {
  const hook = makeHook();
  hook.el.rectWidth = 0;
  hook.el.rectHeight = 0;
  hook.mounted();
  await settle();

  assert.ok(hook.canvas.width >= 1 && hook.canvas.height >= 1);
});

test("resizing the container resizes the backing store", async () => {
  const hook = makeHook({ dprCap: "1" });
  hook.mounted();
  await settle();

  hook.el.rectWidth = 400;
  hook.el.rectHeight = 200;
  observers.resize.forEach((o) => o.callback());

  assert.equal(hook.canvas.width, 400);
  assert.equal(hook.canvas.height, 200);
});

test("scrolling out of view stops rendering, and back into view resumes it", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  observers.intersection.forEach((o) => o.callback([{ isIntersecting: false }]));
  runFrame();
  const whileHidden = engine.renders;
  runFrame();

  assert.equal(engine.renders, whileHidden, "it kept rendering while off-screen");

  observers.intersection.forEach((o) => o.callback([{ isIntersecting: true }]));
  runFrame();

  assert.ok(engine.renders > whileHidden, "it did not resume when scrolled back");
});

test("pause_offscreen=false renders regardless of visibility", async () => {
  const hook = makeHook({ pauseOffscreen: "false" });
  hook.mounted();
  await settle();

  assert.equal(observers.intersection.length, 0, "it observed intersection anyway");
  runFrame();
  assert.ok(engine.renders > 0);
});

// Without preventDefault the context is never restored, which is the
// difference between a canvas that recovers from a backgrounded tab and one
// that is black until reload.
test("context loss is prevented and then recovered from", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  let defaultPrevented = false;
  hook.canvas.dispatchEvent({
    type: "webglcontextlost",
    preventDefault: () => {
      defaultPrevented = true;
    },
  });

  assert.ok(defaultPrevented, "the context can never be restored without preventDefault");
  assert.equal(hook.el.dataset.splatState, "context-lost");

  runFrame();
  const whileLost = engine.renders;
  runFrame();
  assert.equal(engine.renders, whileLost, "it kept rendering with no context");

  hook.canvas.dispatchEvent({ type: "webglcontextrestored" });
  assert.equal(hook.el.dataset.splatState, "ready");
  runFrame();
  assert.ok(engine.renders > whileLost, "it did not resume after the context came back");
});

test("a failed load reports itself in the DOM rather than silently", async () => {
  globalThis.__ENGINE__ = makeEngine({ failLoad: true });

  const hook = makeHook();
  const status = new StubElement("div");
  status.dataset.splatStatus = "";
  hook.el.appendChild(status);

  let dispatched = null;
  hook.el.addEventListener("splat:error", (e) => (dispatched = e));

  hook.mounted();
  await settle();

  assert.equal(hook.el.dataset.splatState, "error");
  assert.match(status.textContent, /could not be loaded/);
  assert.ok(dispatched, "no splat:error event was dispatched");
});

test("a stored camera is used verbatim", async () => {
  const hook = makeHook({
    camera: JSON.stringify({ position: [10, 5, 10], target: [1, 2, 3], fov: 60 }),
  });
  hook.mounted();
  await settle();

  assert.deepEqual(
    { x: hook.camera.position.x, y: hook.camera.position.y, z: hook.camera.position.z },
    { x: 10, y: 5, z: 10 }
  );
  assert.equal(hook.camera.camera.fov, 60);
});

test("malformed camera JSON falls back rather than throwing", async () => {
  const hook = makeHook({ camera: "{not json" });
  hook.mounted();
  await settle();

  assert.equal(hook.el.dataset.splatState, "ready");
});

test("autorotate stops permanently on first interaction", async () => {
  const hook = makeHook({ autorotate: "true" });
  hook.mounted();
  await settle();

  assert.equal(hook.autorotate, true);

  hook.canvas.dispatchEvent({ type: "pointerdown" });
  assert.equal(hook.autorotate, false, "autorotate survived an interaction");

  // And stays off — a scene that starts moving again while someone reads it
  // is worse than one that stays put.
  runFrame();
  assert.equal(hook.autorotate, false);
});

test("changing the src rebuilds the scene", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  const firstCanvas = hook.canvas;
  hook.el.dataset.src = "/scans/other.sog";
  hook.updated();
  await settle();

  assert.equal(engine.destroyed, 1, "the previous app was not destroyed");
  assert.notEqual(hook.canvas, firstCanvas, "the canvas was reused across a src change");
  assert.equal(hook.el.dataset.splatState, "ready");
});

test("an unrelated update does not rebuild", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  const canvas = hook.canvas;
  hook.updated();
  await settle();

  assert.equal(engine.destroyed, 0);
  assert.equal(hook.canvas, canvas);
});

// --- run ------------------------------------------------------------------

let failed = 0;

for (const [name, fn] of tests) {
  await reset();
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}`);
    console.log(`        ${error.message}`);
  }
}

console.error = originalError;

console.log(`\n${tests.length} tests, ${failed} failures`);
process.exit(failed === 0 ? 0 : 1);
