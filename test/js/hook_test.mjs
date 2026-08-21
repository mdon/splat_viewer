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
}

class StubEntity {
  constructor(name) {
    this.name = name;
    this.position = new Vec3();
    this.lookedAt = null;
    this.children = [];
  }
  addComponent(type, options) {
    this[type] = { ...options, instance: null };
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
        this.root = new StubEntity("root");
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
      init() {}
      setCanvasFillMode() {}
      setCanvasResolution() {}
      resizeCanvas(w, h) {
        this.lastResize = { w, h };
      }
      render() {
        engine.renders += 1;
      }
      destroy() {
        this.destroyed = true;
        engine.destroyed += 1;
      }
    },
    AppOptions: class {},
    GSplatComponentSystem: class {},
    CameraComponentSystem: class {},
    GSplatHandler: class {},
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
    createGraphicsDevice: async () => ({ destroy() {} }),
  };
}

// --- harness --------------------------------------------------------------

let currentEngine = makeEngine();

globalThis.document = {
  visibilityState: "visible",
  createElement: (tag) => new StubElement(tag),
  addEventListener(type, fn) {
    (this._l ??= {})[type] = fn;
  },
  removeEventListener(type) {
    delete this._l?.[type];
  },
  listenerCount() {
    return Object.keys(this._l ?? {}).length;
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

test("mounting builds a canvas and reaches the ready state", async () => {
  const hook = makeHook();
  hook.mounted();
  await settle();

  assert.equal(hook.el.dataset.splatState, "ready");
  assert.equal(hook.el.children.length, 1, "the canvas should be the only child left");
  assert.equal(hook.el.children[0].tagName, "CANVAS");
});

test("the loading status is removed once ready", async () => {
  const hook = makeHook();
  const status = new StubElement("div");
  status.dataset.splatStatus = "";
  hook.el.appendChild(status);

  hook.mounted();
  await settle();

  assert.equal(status.parent, null, "the status element should be gone");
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
