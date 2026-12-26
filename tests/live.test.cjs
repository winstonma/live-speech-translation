const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const languageData = require("../src/languages.js");
const { normalizeProxyUrl } = require("../src/proxy.js");
const { createSessionController } = require("../src/session.js");
const { createUI } = require("../src/ui.js");
const workletCode = fs.readFileSync(require("node:path").join(__dirname, "../src/pcm-capture.mjs"), "utf8");

function signal() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function observableList() {
  const items = [];
  const waiters = new Map();
  return {
    items,
    add(item) {
      const index = items.push(item) - 1;
      if (waiters.has(index)) {
        waiters.get(index).resolve(item);
        waiters.delete(index);
      }
    },
    waitFor(index) {
      if (index < items.length) return Promise.resolve(items[index]);
      if (!waiters.has(index)) waiters.set(index, signal());
      return waiters.get(index).promise;
    },
  };
}

function resample(Processor, rate, frequency) {
  const chunks = [];
  globalThis.sampleRate = rate;
  const processor = new Processor();
  processor.port.postMessage = (message) => {
    if (message.audio) chunks.push(message.audio);
  };
  for (let offset = 0; offset < rate; offset += 128) {
    const length = Math.min(128, rate - offset);
    const input = Float32Array.from(
      { length },
      (_, i) => 0.5 * Math.sin((2 * Math.PI * frequency * (offset + i)) / rate),
    );
    processor.process([[input]]);
  }
  processor.port.onmessage({ data: "flush" });
  const values = chunks.flatMap((buffer) => {
    const view = new DataView(buffer);
    return Array.from({ length: view.byteLength / 2 }, (_, i) => view.getInt16(i * 2, true) / 32768);
  });
  const rms = Math.sqrt(values.slice(100, -100).reduce((sum, value) => sum + value * value, 0) / (values.length - 200));
  return { length: values.length, rms };
}

test("worklet resamples to 16 kHz and filters frequencies above Nyquist", async () => {
  const globals = ["AudioWorkletProcessor", "registerProcessor", "sampleRate"];
  const descriptors = globals.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  let Processor;
  globalThis.AudioWorkletProcessor = class {
    constructor() {
      this.port = {};
    }
  };
  globalThis.registerProcessor = (name, processor) => {
    assert.equal(name, "pcm-capture");
    Processor = processor;
  };
  try {
    await import("../src/pcm-capture.mjs");
    assert.ok(Processor);
    for (const rate of [16000, 44100, 48000]) {
      const speech = resample(Processor, rate, 1000);
      assert.ok(Math.abs(speech.length - 16000) < 20, `${rate}: ${speech.length} samples`);
      assert.ok(speech.rms > 0.33 && speech.rms < 0.37, `${rate}: speech RMS ${speech.rms}`);
      if (rate > 16000) {
        const high = resample(Processor, rate, 12000);
        assert.ok(high.rms < 0.02, `${rate}: alias RMS ${high.rms}`);
      }
    }
  } finally {
    globals.forEach((name, i) => {
      if (descriptors[i]) Object.defineProperty(globalThis, name, descriptors[i]);
      else delete globalThis[name];
    });
  }
});

test("normalizes valid proxy URLs and rejects invalid ones", () => {
  const cases = [
    ["", ""],
    ["   ", ""],
    ["proxy.example.com", "wss://proxy.example.com"],
    ["localhost:8080", "wss://localhost:8080"],
    ["https://proxy.example.com/v1/", "wss://proxy.example.com/v1"],
    ["http://localhost:8080/", "ws://localhost:8080"],
    ["wss://proxy.example.com/path/?", null],
    ["wss://proxy.example.com/#", null],
    ["wss://proxy.example.com/?foo=bar", null],
    ["wss://user:pass@proxy.example.com", null],
    ["wss://user@proxy.example.com", null],
    ["ftp://proxy.example.com", null],
    ["not a url", null],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeProxyUrl(input), expected, JSON.stringify(input));
  }
});

function createApp({
  googleGenAI = null,
  pendingMicrophone = false,
  ignoreConnectionAbort = false,
  savedKey = null,
  savedProxy = null,
  savedLanguage = null,
  savedLanguages = null,
  savedTarget = null,
  blockedStorage = false,
  failWrites = false,
} = {}) {
  const elements = {};
  function element(tagName = "div") {
    return {
      tagName,
      textContent: "",
      value: "",
      checked: false,
      disabled: false,
      children: [],
      appendChild(child) {
        this.children.push(child);
        child.parentElement = this;
      },
      setAttribute(name, value) {
        this[name] = value;
      },
      removeAttribute(name) {
        delete this[name];
        if (name === "open") this.open = false;
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
        this.onclose?.({ type: "close" });
      },
      style: {
        properties: {},
        setProperty(name, value) {
          this.properties[name] = value;
        },
        removeProperty(name) {
          delete this.properties[name];
        },
      },
      focus() {
        this.focused = true;
      },
    };
  }
  for (const id of [
    "mainPage",
    "settingsPage",
    "openSettings",
    "closeSettings",
    "apiKey",
    "saveKey",
    "clearKey",
    "proxyUrl",
    "saveProxy",
    "clearProxy",
    "mainNotice",
    "mainNoticeText",
    "mainNoticeSettings",
    "keyMessage",
    "proxyMessage",
    "sourceLanguagesButton",
    "sourceLanguageDialog",
    "closeSourceLanguages",
    "confirmSourceLanguages",
    "sourceLanguageSearch",
    "sourceLanguageOptions",
    "sourceLanguageEmpty",
    "sourceLanguageLabel",
    "autoDetect",
    "targetLanguage",
    "toggleTranscription",
    "status",
    "debug",
    "result",
  ]) {
    elements[id] = element(id === "targetLanguage" ? "select" : id === "sourceLanguageOptions" ? "fieldset" : "div");
  }
  elements.sourceLanguageDialog.open = false;
  elements.sourceLanguageEmpty.hidden = true;
  const statusWaiters = [];
  let status = elements.status.textContent;
  Object.defineProperty(elements.status, "textContent", {
    get: () => status,
    set(value) {
      status = value;
      for (let i = statusWaiters.length - 1; i >= 0; i--) {
        if (statusWaiters[i].pattern.test(value)) statusWaiters.splice(i, 1)[0].resolve(value);
      }
    },
  });
  function waitForStatus(pattern) {
    if (pattern.test(status)) return Promise.resolve(status);
    const waiting = signal();
    statusWaiters.push({ pattern, resolve: waiting.resolve });
    return waiting.promise;
  }
  elements.settingsPage.hidden = true;
  elements.mainNotice.hidden = true;
  elements.mainNotice.scrollIntoViewCalls = [];
  elements.mainNotice.scrollIntoView = (options) => {
    elements.mainNotice.scrollIntoViewCalls.push(options);
  };
  elements.keyMessage.hidden = true;
  elements.proxyMessage.hidden = true;
  elements.apiKey.value = "test-key";
  const sourceOptions = [];
  elements.sourceLanguageOptions.appendChild = (child) => {
    child.parentElement = elements.sourceLanguageOptions;
    elements.sourceLanguageOptions.children.push(child);
    for (const input of child.children.filter((item) => item.tagName === "input")) sourceOptions.push(input);
  };
  elements.sourceLanguageOptions.querySelectorAll = () => sourceOptions;
  Object.defineProperty(elements.targetLanguage, "options", {
    get() {
      return this.children;
    },
  });
  Object.defineProperty(elements.targetLanguage, "selectedOptions", {
    get() {
      return this.options.filter((option) => option.value === this.value);
    },
  });
  const track = {
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  let resolveMicrophone;
  const microphone = pendingMicrophone
    ? new Promise((resolve) => {
        resolveMicrophone = resolve;
      })
    : Promise.resolve(stream);
  const timers = new Map();
  const idleTimerScheduled = signal();
  let nextTimer = 0;
  const socketEvents = observableList();
  const sockets = socketEvents.items;
  class LiveSession {
    constructor(connection) {
      this.connection = connection;
      this.sent = connection.sent;
    }
    sendRealtimeInput(message) {
      this.sent.push(message);
    }
    close() {
      this.connection.close(1000, "Done");
    }
  }
  class LiveConnection {
    constructor(params, apiKey, resolve, reject) {
      this.params = params;
      this.config = params.config;
      this.callbacks = params.callbacks;
      this.apiKey = apiKey;
      this.resolve = resolve;
      this.reject = reject;
      this.readyState = 0;
      this.opened = false;
      this.sent = [];
      this.session = new LiveSession(this);
      this.closed = signal();
    }
    open() {
      this.opened = true;
      this.readyState = 1;
      this.callbacks.onopen?.();
      this.resolve(this.session);
      return this.connectionPromise.then(() => {});
    }
    message(data) {
      this.callbacks.onmessage(data);
    }
    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => {
        this.callbacks.onclose?.({ code, reason });
        if (!this.opened) this.reject(new Error(`Connection closed (${code}) ${reason}`));
        this.closed.resolve();
      });
    }
  }
  class GoogleGenAI {
    constructor({ apiKey, httpOptions }) {
      this.apiKey = apiKey;
      this.apiVersion = httpOptions.apiVersion;
      this.live = {
        apiClient: {
          getWebsocketBaseUrl: () => "wss://generativelanguage.googleapis.com/",
        },
        connect: (params) => {
          let resolve;
          let reject;
          const connectionPromise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
          });
          const connection = new LiveConnection(params, apiKey, resolve, reject);
          connection.connectionPromise = connectionPromise;
          connection.websocketBaseUrl = this.live.apiClient.getWebsocketBaseUrl();
          connection.apiVersion = this.apiVersion;
          socketEvents.add(connection);
          if (!ignoreConnectionAbort)
            params.config.abortSignal.addEventListener("abort", () => connection.close(1000, "Aborted"));
          return connectionPromise;
        },
      };
    }
  }
  class Node {
    connect() {}
    disconnect() {
      this.disconnected = true;
    }
  }
  const workletBlobs = [];
  const workletModuleUrls = [];
  const workletLoaded = signal();
  class AudioContext {
    constructor() {
      this.state = "running";
      this.sampleRate = 48000;
      this.audioWorklet = {
        addModule: async (url) => {
          workletModuleUrls.push(url);
        },
      };
      this.destination = {};
    }
    createMediaStreamSource() {
      return new Node();
    }
    createGain() {
      return Object.assign(new Node(), { gain: { value: 1 } });
    }
    close() {
      this.state = "closed";
      return Promise.resolve();
    }
  }
  class AudioWorkletNode extends Node {
    constructor() {
      super();
      this.port = {
        postMessage: (message) => {
          this.lastMessage = message;
        },
      };
      worklets.push(this);
    }
  }
  const worklets = [];
  const storage = new Map();
  if (savedKey !== null) storage.set("gemini_api_key", savedKey);
  if (savedProxy !== null) storage.set("proxy_url", savedProxy);
  if (savedLanguage !== null) storage.set("source_language", savedLanguage);
  if (savedLanguages !== null) storage.set("source_languages", savedLanguages);
  if (savedTarget !== null) storage.set("target_language", savedTarget);
  let microphoneRequests = 0;
  const documentListeners = {};
  const scrollToCalls = [];
  const scrollingElement = { scrollHeight: 1000, scrollTop: 0 };
  const visualViewportListeners = { resize: [], scroll: [] };
  const visualViewport = {
    height: 800,
    offsetTop: 0,
    addEventListener(type, listener) {
      visualViewportListeners[type].push(listener);
    },
    removeEventListener(type, listener) {
      visualViewportListeners[type] = visualViewportListeners[type].filter((item) => item !== listener);
    },
    dispatch(type) {
      for (const listener of [...visualViewportListeners[type]]) listener();
    },
  };
  const context = {
    document: {
      getElementById: (id) => elements[id],
      createElement: element,
      scrollingElement,
      addEventListener: (type, listener) => {
        documentListeners[type] = listener;
      },
    },
    window: {
      AudioContext,
      innerHeight: 800,
      visualViewport,
      scrollTo: (x, y) => {
        scrollToCalls.push([x, y]);
        scrollingElement.scrollTop = Math.max(
          0,
          Math.min(y, Math.max(0, scrollingElement.scrollHeight - context.window.innerHeight)),
        );
      },
    },
    navigator: {
      mediaDevices: {
        getUserMedia: () => {
          microphoneRequests++;
          return microphone;
        },
      },
    },
    localStorage: {
      getItem: (key) => {
        if (blockedStorage) throw new Error("The operation is insecure.");
        return storage.get(key) ?? null;
      },
      setItem: (key, value) => {
        if (blockedStorage || failWrites) throw new Error("The operation is insecure.");
        storage.set(key, value);
      },
      removeItem: (key) => {
        if (blockedStorage || failWrites) throw new Error("The operation is insecure.");
        storage.delete(key);
      },
    },
    GoogleGenAI,
    AbortController,
    AudioWorkletNode,
    Blob,
    workletCode,
    URL: {
      createObjectURL: (blob) => {
        workletBlobs.push(blob);
        return "blob:test";
      },
      revokeObjectURL() {
        workletLoaded.resolve();
      },
    },
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
    setTimeout: (fn, delay) => {
      const id = ++nextTimer;
      timers.set(id, fn);
      if (delay === 90000) idleTimerScheduled.resolve();
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    console: { log() {}, error() {} },
    alert: (message) => {
      alerts.push(message);
    },
  };
  const alerts = [];
  const ui = createUI(context);
  const session = createSessionController({ ui, GoogleGenAI: googleGenAI || GoogleGenAI, workletCode, env: context });
  ui.bindSession(session);
  return {
    ui,
    elements,
    sourceOptions,
    documentListeners,
    track,
    stream,
    sockets,
    waitForSocket: socketEvents.waitFor,
    waitForStatus,
    worklets,
    workletBlobs,
    workletModuleUrls,
    workletLoaded: workletLoaded.promise,
    idleTimerScheduled: idleTimerScheduled.promise,
    timers,
    resolveMicrophone,
    storage,
    alerts,
    window: context.window,
    visualViewportListeners,
    scrollToCalls,
    scrollingElement,
    get microphoneRequests() {
      return microphoneRequests;
    },
  };
}

test("source language picker opens as a modal and closes via backdrop, buttons, or close event", () => {
  const app = createApp();
  assert.equal(app.elements.sourceLanguageDialog.open, false);
  app.elements.sourceLanguagesButton.onclick();
  assert.equal(app.elements.sourceLanguageDialog.open, true);
  assert.equal(app.elements.sourceLanguagesButton["aria-expanded"], "true");
  app.elements.sourceLanguageDialog.onclick({ target: app.elements.sourceLanguageOptions });
  assert.equal(app.elements.sourceLanguageDialog.open, true);
  app.elements.sourceLanguageDialog.onclick({ target: app.elements.sourceLanguageDialog });
  assert.equal(app.elements.sourceLanguageDialog.open, false);
  assert.equal(app.elements.sourceLanguagesButton["aria-expanded"], "false");
  app.elements.sourceLanguagesButton.onclick();
  app.elements.confirmSourceLanguages.onclick();
  assert.equal(app.elements.sourceLanguageDialog.open, false);
  app.elements.sourceLanguagesButton.onclick();
  app.elements.closeSourceLanguages.onclick();
  assert.equal(app.elements.sourceLanguageDialog.open, false);
  app.elements.sourceLanguagesButton.onclick();
  app.elements.sourceLanguageDialog.close();
  assert.equal(app.elements.sourceLanguagesButton["aria-expanded"], "false");
});

test("source language picker resizes above the on-screen keyboard", () => {
  const app = createApp();
  app.elements.sourceLanguagesButton.onclick();
  const dialog = app.elements.sourceLanguageDialog;
  assert.equal(dialog.style.properties["--picker-max-height"], "776px");
  assert.equal(dialog.style.properties["--picker-bottom-inset"], "0px");
  app.window.visualViewport.height = 420;
  app.window.visualViewport.dispatch("resize");
  assert.equal(dialog.style.properties["--picker-max-height"], "396px");
  assert.equal(dialog.style.properties["--picker-bottom-inset"], "380px");
  app.elements.confirmSourceLanguages.onclick();
  assert.equal(app.visualViewportListeners.resize.length, 0);
  assert.equal(app.visualViewportListeners.scroll.length, 0);
});

test("source language changes reconnect once when the picker closes", () => {
  const app = createApp({ savedKey: "saved-key" });
  const old = app.sockets[0];
  app.elements.sourceLanguagesButton.onclick();
  for (const code of ["en-US", "ko"]) {
    const option = app.sourceOptions.find((item) => item.value === code);
    option.checked = true;
    option.onchange();
  }
  assert.equal(app.sockets.length, 1);
  assert.notEqual(old.readyState, 3);
  assert.equal(app.storage.get("source_languages"), "en-US,ja,ko");
  assert.equal(app.elements.sourceLanguageLabel.textContent, "English (US), Japanese, Korean");
  app.elements.confirmSourceLanguages.onclick();
  assert.equal(old.readyState, 3);
  assert.equal(app.sockets.length, 2);

  const second = app.sockets[1];
  app.elements.sourceLanguagesButton.onclick();
  const korean = app.sourceOptions.find((item) => item.value === "ko");
  korean.checked = false;
  korean.onchange();
  assert.equal(app.sockets.length, 2);
  assert.notEqual(second.readyState, 3);
  app.elements.sourceLanguageDialog.close();
  assert.equal(second.readyState, 3);
  assert.equal(app.sockets.length, 3);
  assert.equal(app.storage.get("source_languages"), "en-US,ja");
});

test("transcription follows new output at the bottom and stops when scrolled up", async () => {
  const app = createApp();
  app.scrollingElement.scrollHeight = 1500;
  app.scrollingElement.scrollTop = 700;
  const starting = app.elements.toggleTranscription.onclick();
  const ws = app.sockets[0];
  ws.open();
  ws.message({ setupComplete: {} });
  await starting;
  assert.deepEqual(app.scrollToCalls.at(-1), [0, 1500]);
  app.scrollToCalls.length = 0;

  app.scrollingElement.scrollHeight = 1600;
  ws.message({ serverContent: { inputTranscription: { text: "hello" } } });
  assert.deepEqual(app.scrollToCalls, [[0, 1600]]);
  assert.equal(app.scrollingElement.scrollTop, 800);
  app.scrollToCalls.length = 0;

  app.scrollingElement.scrollHeight = 2000;
  app.scrollingElement.scrollTop = 0;
  ws.message({ serverContent: { inputTranscription: { text: " world" } } });
  assert.deepEqual(app.scrollToCalls, []);
  assert.equal(app.elements.result.children[0].children[1].textContent, "hello world");

  app.scrollingElement.scrollHeight = 2100;
  app.scrollingElement.scrollTop = 1180;
  ws.message({ serverContent: { outputTranscription: { text: "bonjour" } } });
  assert.deepEqual(app.scrollToCalls, [[0, 2100]]);
  assert.equal(app.scrollingElement.scrollTop, 1300);

  // Make DOM writes grow the page so the near-bottom check must happen before the write.
  const originalEl = app.elements.result.children[0].children[1];
  let text = originalEl.textContent;
  Object.defineProperty(originalEl, "textContent", {
    get: () => text,
    set: (value) => {
      text = value;
      app.scrollingElement.scrollHeight += 500;
    },
  });
  app.scrollingElement.scrollTop = app.scrollingElement.scrollHeight - 800;
  app.scrollToCalls.length = 0;
  ws.message({ serverContent: { inputTranscription: { text: "!" } } });
  assert.deepEqual(app.scrollToCalls, [[0, app.scrollingElement.scrollHeight]]);

  app.scrollingElement.scrollHeight = 3000;
  app.scrollingElement.scrollTop = 0;
  app.scrollToCalls.length = 0;
  app.ui.addResult();
  assert.equal(app.elements.result.children.length, 2);
  assert.deepEqual(app.scrollToCalls, []);

  // Also make appending a new block grow the page to protect the ordering in the block path.
  const result = app.elements.result;
  const appendChild = result.appendChild;
  result.appendChild = (child) => {
    app.scrollingElement.scrollHeight += 500;
    appendChild.call(result, child);
  };
  app.scrollingElement.scrollHeight = 3200;
  app.scrollingElement.scrollTop = 2400;
  app.scrollToCalls.length = 0;
  app.ui.addResult();
  assert.equal(app.elements.result.children.length, 3);
  assert.deepEqual(app.scrollToCalls, [[0, 3700]]);
});

test("renders source and target languages from the language data", () => {
  const app = createApp();
  assert.deepEqual(
    app.sourceOptions.map((option) => option.value),
    Array.from(languageData.SOURCE_LANGUAGES, (language) => language.code),
  );
  assert.deepEqual(
    app.elements.targetLanguage.options.map((option) => option.value),
    Array.from(languageData.TARGET_LANGUAGES, (language) => language.code),
  );
  assert.deepEqual(
    app.sourceOptions.filter((option) => option.checked).map((option) => option.value),
    ["ja"],
  );
  assert.equal(app.elements.targetLanguage.value, "zh-Hant");
  assert.equal(app.sourceOptions.length, 106);
  assert.equal(app.elements.targetLanguage.options.length, 106);
  assert.equal(new Set(app.sourceOptions.map((option) => option.value)).size, 106);
  for (const code of ["ceb", "en-NG", "fy", "nb", "pt-PT"]) {
    assert.ok(
      app.sourceOptions.some((option) => option.value === code),
      `${code} source option`,
    );
    assert.ok(
      app.elements.targetLanguage.options.some((option) => option.value === code),
      `${code} target option`,
    );
  }
});

test("settings navigation preserves key storage and restores the saved key", () => {
  const app = createApp();
  app.elements.openSettings.onclick();
  assert.equal(app.elements.mainPage.hidden, true);
  assert.equal(app.elements.openSettings.hidden, true);
  assert.equal(app.elements.settingsPage.hidden, false);
  app.elements.apiKey.value = " saved-key ";
  app.elements.saveKey.onclick();
  assert.equal(app.storage.get("gemini_api_key"), "saved-key");
  assert.equal(app.elements.keyMessage.textContent, "Saved.");
  assert.equal(app.elements.keyMessage.hidden, false);
  app.elements.closeSettings.onclick();
  assert.equal(app.elements.settingsPage.hidden, true);
  assert.equal(app.elements.mainPage.hidden, false);
  assert.equal(app.elements.openSettings.hidden, false);
  const restored = createApp({ savedKey: app.storage.get("gemini_api_key") });
  assert.equal(restored.elements.apiKey.value, "saved-key");
  app.elements.clearKey.onclick();
  assert.equal(app.storage.has("gemini_api_key"), false);
  assert.equal(app.elements.apiKey.value, "");
  app.elements.toggleTranscription.onclick();
  assert.equal(app.elements.mainNotice.hidden, false);
  assert.match(app.elements.mainNoticeText.textContent, /Settings/);
  assert.deepEqual(app.elements.mainNotice.scrollIntoViewCalls, [{ block: "nearest" }]);
  app.elements.mainNoticeSettings.onclick();
  assert.equal(app.elements.mainNotice.hidden, true);
  assert.equal(app.elements.settingsPage.hidden, false);
  assert.equal(app.alerts.length, 0);
  assert.equal(app.sockets[0].readyState, 3);
});

test("source language search filters options, shows an empty state, and resets when closing the picker", () => {
  const app = createApp();
  app.elements.sourceLanguagesButton.onclick();
  assert.equal(app.elements.sourceLanguageEmpty.hidden, true);
  app.elements.sourceLanguageSearch.value = "jap";
  app.elements.sourceLanguageSearch.oninput();
  const visibleByLabel = app.sourceOptions.filter((option) => !option.parentElement.hidden).map((o) => o.value);
  assert.deepEqual(visibleByLabel, ["ja"]);
  assert.equal(app.elements.sourceLanguageEmpty.hidden, true);

  app.elements.sourceLanguageSearch.value = "zzzz";
  app.elements.sourceLanguageSearch.oninput();
  assert.deepEqual(
    app.sourceOptions.filter((option) => !option.parentElement.hidden),
    [],
  );
  assert.equal(app.elements.sourceLanguageEmpty.hidden, false);

  app.elements.sourceLanguageSearch.value = "pt-br";
  app.elements.sourceLanguageSearch.oninput();
  const visibleByCode = app.sourceOptions.filter((option) => !option.parentElement.hidden).map((o) => o.value);
  assert.deepEqual(visibleByCode, ["pt-BR"]);
  assert.equal(app.elements.sourceLanguageEmpty.hidden, true);

  app.elements.confirmSourceLanguages.onclick();
  assert.equal(app.elements.sourceLanguageSearch.value, "");
  assert.equal(app.sourceOptions.filter((option) => !option.parentElement.hidden).length, app.sourceOptions.length);
  assert.equal(app.elements.sourceLanguageEmpty.hidden, true);

  app.elements.sourceLanguagesButton.onclick();
  app.elements.sourceLanguageSearch.value = "jap";
  app.elements.sourceLanguageSearch.oninput();
  app.elements.sourceLanguageDialog.close();
  assert.equal(app.elements.sourceLanguageSearch.value, "");
  assert.equal(app.sourceOptions.filter((option) => !option.parentElement.hidden).length, app.sourceOptions.length);
});

test("blocked storage does not prevent startup or handler binding", () => {
  const app = createApp({ blockedStorage: true, savedKey: "saved-key" });
  assert.match(app.elements.debug.textContent, /Could not restore saved settings/);
  assert.equal(app.elements.sourceLanguageLabel.textContent, "Japanese");
  assert.equal(app.storage.get("gemini_api_key"), "saved-key");
  assert.notEqual(app.elements.apiKey.value, "saved-key");
  assert.equal(app.sockets.length, 0);
  app.elements.openSettings.onclick();
  assert.equal(app.elements.mainPage.hidden, true);
  assert.equal(app.elements.settingsPage.hidden, false);
  app.elements.closeSettings.onclick();
  assert.equal(app.elements.settingsPage.hidden, true);
  assert.equal(app.elements.mainPage.hidden, false);
});

test("blocked storage allows in-session key, proxy, language, and start actions", async () => {
  const app = createApp({ blockedStorage: true });
  app.elements.apiKey.value = "session-key";
  app.elements.saveKey.onclick();
  assert.match(app.elements.keyMessage.textContent, /for this session/);
  assert.equal(app.sockets.length, 1);
  assert.equal(app.sockets[0].apiKey, "session-key");

  app.elements.proxyUrl.value = "https://proxy.example.com/";
  app.elements.saveProxy.onclick();
  assert.match(app.elements.proxyMessage.textContent, /for this session/);
  assert.equal(app.sockets.length, 2);
  assert.equal(app.sockets[1].websocketBaseUrl, "wss://proxy.example.com");

  app.elements.targetLanguage.value = "en";
  app.elements.targetLanguage.onchange();
  assert.equal(app.sockets.length, 3);
  assert.equal(app.sockets[2].websocketBaseUrl, "wss://proxy.example.com");

  app.elements.clearProxy.onclick();
  assert.equal(app.sockets.length, 4);
  assert.equal(app.sockets[3].websocketBaseUrl, "wss://generativelanguage.googleapis.com");

  const starting = app.elements.toggleTranscription.onclick();
  app.sockets[3].open();
  app.sockets[3].message({ setupComplete: {} });
  await starting;
  assert.equal(app.worklets.length, 1);

  app.elements.toggleTranscription.onclick();
  app.elements.clearKey.onclick();
  assert.equal(app.elements.apiKey.value, "");
  assert.match(app.elements.keyMessage.textContent, /may still be saved/);
  assert.equal(app.alerts.length, 0);
});

test("failed writes keep the in-session proxy and warn when clearing saved values", () => {
  const app = createApp({
    failWrites: true,
    savedKey: "saved-key",
    savedProxy: "wss://old-proxy.example.com",
  });
  assert.equal(app.sockets[0].websocketBaseUrl, "wss://old-proxy.example.com");

  app.elements.proxyUrl.value = "https://new-proxy.example.com/";
  app.elements.saveProxy.onclick();
  assert.match(app.elements.proxyMessage.textContent, /for this session/);
  assert.equal(app.sockets[1].websocketBaseUrl, "wss://new-proxy.example.com");

  app.elements.clearProxy.onclick();
  assert.match(app.elements.proxyMessage.textContent, /may still be saved/);
  assert.equal(app.sockets[2].websocketBaseUrl, "wss://generativelanguage.googleapis.com");

  app.elements.clearKey.onclick();
  assert.equal(app.elements.apiKey.value, "");
  assert.match(app.elements.keyMessage.textContent, /may still be saved/);
  assert.equal(app.sockets[2].readyState, 3);
  assert.equal(app.alerts.length, 0);
});

test("saving a proxy persists it, replaces the preconnection, and routes through the proxy", async () => {
  const app = createApp({ savedKey: "saved-key" });
  const old = app.sockets[0];
  app.elements.proxyUrl.value = "https://proxy.example.com/";
  app.elements.saveProxy.onclick();
  assert.equal(app.storage.get("proxy_url"), "wss://proxy.example.com");
  assert.equal(app.elements.proxyUrl.value, "wss://proxy.example.com");
  assert.equal(app.elements.proxyMessage.textContent, "Proxy saved.");
  assert.equal(old.readyState, 3);
  const ws = app.sockets[1];
  assert.equal(ws.websocketBaseUrl, "wss://proxy.example.com");
  ws.open();
  ws.message({ setupComplete: {} });
  await app.waitForStatus(/Connected and ready/);

  const restored = createApp({
    savedKey: "saved-key",
    savedProxy: app.storage.get("proxy_url"),
  });
  assert.equal(restored.elements.proxyUrl.value, "wss://proxy.example.com");
  assert.equal(restored.sockets[0].websocketBaseUrl, "wss://proxy.example.com");

  restored.elements.proxyUrl.value = "bad proxy url";
  restored.elements.saveProxy.onclick();
  assert.match(restored.elements.proxyMessage.textContent, /valid proxy URL/);
  assert.equal(restored.storage.get("proxy_url"), "wss://proxy.example.com");

  restored.elements.clearProxy.onclick();
  assert.equal(restored.storage.has("proxy_url"), false);
  assert.equal(restored.elements.proxyUrl.value, "");
  assert.equal(restored.sockets[1].websocketBaseUrl, "wss://generativelanguage.googleapis.com");
  assert.equal(restored.alerts.length, 0);
});

test("proxy hostnames without a scheme default to wss", () => {
  const app = createApp({ savedKey: "saved-key" });
  app.elements.proxyUrl.value = "proxy.example.com";
  app.elements.saveProxy.onclick();
  assert.equal(app.storage.get("proxy_url"), "wss://proxy.example.com");
  assert.equal(app.sockets[1].websocketBaseUrl, "wss://proxy.example.com");
});

test("invalid saved proxy does not fall back to a direct connection", async () => {
  const app = createApp({ savedKey: "saved-key", savedProxy: "ftp://proxy.example.com" });
  assert.equal(app.sockets.length, 0);
  assert.match(app.elements.status.textContent, /Invalid proxy URL/);
  await app.elements.toggleTranscription.onclick();
  assert.equal(app.sockets.length, 0);
  assert.equal(app.track.stopped, false);
  assert.equal(app.elements.mainNotice.hidden, false);
  assert.match(app.elements.mainNoticeText.textContent, /valid proxy URL/);
  assert.equal(app.alerts.length, 0);
});

test("unsaved proxy input is ignored until saved", () => {
  const app = createApp({ savedKey: "saved-key" });
  const old = app.sockets[0];
  app.elements.proxyUrl.value = "https://proxy.example.com/";
  app.elements.targetLanguage.value = "en";
  app.elements.targetLanguage.onchange();
  assert.equal(app.storage.has("proxy_url"), false);
  assert.equal(old.readyState, 3);
  assert.equal(app.sockets[1].websocketBaseUrl, "wss://generativelanguage.googleapis.com");
  app.elements.saveProxy.onclick();
  assert.equal(app.storage.get("proxy_url"), "wss://proxy.example.com");
  assert.equal(app.sockets[2].websocketBaseUrl, "wss://proxy.example.com");
});

test("saving an invalid proxy keeps the existing preconnection", () => {
  const app = createApp({ savedKey: "saved-key" });
  const ws = app.sockets[0];
  app.elements.proxyUrl.value = "wss://user:pass@proxy.example.com";
  app.elements.saveProxy.onclick();
  assert.equal(app.storage.has("proxy_url"), false);
  assert.equal(app.sockets.length, 1);
  assert.equal(ws.readyState, 0);
  assert.match(app.elements.proxyMessage.textContent, /valid proxy URL/);
  assert.equal(app.alerts.length, 0);
});

test("automatic reconnection keeps using the proxy", async () => {
  const app = createApp({ savedKey: "saved-key", savedProxy: "wss://proxy.example.com" });
  const starting = app.elements.toggleTranscription.onclick();
  const first = app.sockets[0];
  assert.equal(first.websocketBaseUrl, "wss://proxy.example.com");
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  first.close(1000);
  const second = await app.waitForSocket(1);
  assert.equal(second.websocketBaseUrl, "wss://proxy.example.com");
  await second.open();
  second.message({ setupComplete: {} });
  await app.waitForStatus(/Transcribing.*lost/);
});

test("preconnects on load without microphone access and reuses the selected languages", async () => {
  const app = createApp({ savedKey: "saved-key", savedLanguage: "en-US", savedTarget: "ko" });
  assert.equal(app.microphoneRequests, 0);
  assert.equal(app.sockets.length, 1);
  const ws = app.sockets[0];
  assert.equal(ws.websocketBaseUrl, "wss://generativelanguage.googleapis.com");
  assert.equal(ws.apiVersion, "v1beta");
  ws.open();
  assert.deepEqual(JSON.parse(JSON.stringify(ws.config.inputAudioTranscription)), { languageCodes: ["en-US"] });
  assert.equal(ws.config.translationConfig.targetLanguageCode, "ko");
  ws.message({ setupComplete: {} });
  await app.waitForStatus(/Connected and ready/);
  assert.match(app.elements.status.textContent, /Connected/);
  const starting = app.elements.toggleTranscription.onclick();
  await starting;
  assert.equal(app.sockets.length, 1);
  assert.equal(app.microphoneRequests, 1);
  assert.equal(app.elements.sourceLanguageOptions.disabled, true);
  assert.equal(app.elements.targetLanguage.disabled, true);
  assert.equal(app.worklets.length, 1);
  assert.equal(app.elements.result.children[0].children[2].textContent, "Korean");
});

test("language changes replace the preconnection and automatic detection sends no hint", async () => {
  const app = createApp({ savedKey: "saved-key" });
  const old = app.sockets[0];
  app.elements.autoDetect.onclick();
  assert.equal(old.readyState, 3);
  assert.equal(app.storage.get("source_languages"), "");
  const ws = app.sockets[1];
  ws.open();
  assert.deepEqual(JSON.parse(JSON.stringify(ws.config.inputAudioTranscription)), {});
  ws.message({ setupComplete: {} });
  await app.waitForStatus(/Connected and ready/);
  assert.match(app.elements.status.textContent, /Connected/);
});

test("multiple source languages are persisted, restored, and sent as hints", async () => {
  const app = createApp({ savedKey: "saved-key" });
  const english = app.sourceOptions.find((option) => option.value === "en-US");
  english.checked = true;
  english.onchange();
  assert.equal(app.sockets[0].readyState, 3);
  assert.equal(app.storage.get("source_languages"), "en-US,ja");
  assert.equal(app.elements.sourceLanguageLabel.textContent, "English (US), Japanese");
  const ws = app.sockets[1];
  ws.open();
  assert.deepEqual(JSON.parse(JSON.stringify(ws.config.inputAudioTranscription)), { languageCodes: ["en-US", "ja"] });
  ws.message({ setupComplete: {} });
  await app.waitForStatus(/Connected and ready/);
  const restored = createApp({ savedKey: "saved-key", savedLanguages: app.storage.get("source_languages") });
  assert.equal(restored.elements.sourceLanguageLabel.textContent, "English (US), Japanese");
  restored.sockets[0].open();
  assert.deepEqual(JSON.parse(JSON.stringify(restored.sockets[0].config.inputAudioTranscription)), {
    languageCodes: ["en-US", "ja"],
  });
});

test("restores legacy source language codes", () => {
  const app = createApp({
    savedLanguages: "ja-JP,en-US,zh-TW,zh-CN,ko-KR,fr-FR,de-DE,es-ES,pt-BR,it-IT",
  });
  const selected = app.sourceOptions
    .filter((option) => option.checked)
    .map((option) => option.value)
    .sort();
  assert.deepEqual(selected, ["de", "en-US", "es", "fr", "it", "ja", "ko", "pt-BR", "zh-Hans", "zh-Hant"]);
});

test("target changes update persisted settings and replace the connection", async () => {
  const app = createApp({ savedKey: "saved-key" });
  app.elements.targetLanguage.value = "en";
  app.elements.targetLanguage.onchange();
  assert.equal(app.sockets[0].readyState, 3);
  assert.equal(app.storage.get("target_language"), "en");
  const ws = app.sockets[1];
  ws.open();
  assert.deepEqual(JSON.parse(JSON.stringify(ws.config.inputAudioTranscription)), { languageCodes: ["ja"] });
  assert.equal(ws.config.translationConfig.targetLanguageCode, "en");
  ws.message({ setupComplete: {} });
  await app.waitForStatus(/Connected and ready/);
  assert.match(app.elements.status.textContent, /Connected/);
});

test("expired preconnection is closed and Start establishes a new one", async () => {
  const app = createApp({ savedKey: "saved-key" });
  const old = app.sockets[0];
  old.open();
  old.message({ setupComplete: {} });
  await app.idleTimerScheduled;
  assert.equal(app.timers.size, 1);
  [...app.timers.values()][0]();
  assert.equal(old.readyState, 3);
  assert.match(app.elements.status.textContent, /reconnect/);
  const starting = app.elements.toggleTranscription.onclick();
  const ws = app.sockets[1];
  ws.open();
  ws.message({ setupComplete: {} });
  await starting;
  assert.equal(app.worklets.length, 1);
});

test("preconnection failures are reported and Start can retry", async () => {
  const app = createApp({ savedKey: "saved-key" });
  app.sockets[0].close(1006);
  await app.waitForStatus(/Failed/);
  assert.match(app.elements.status.textContent, /Failed/);
  const starting = app.elements.toggleTranscription.onclick();
  const ws = app.sockets[1];
  ws.open();
  ws.message({ setupComplete: {} });
  await starting;
  assert.equal(app.worklets.length, 1);
});

test("synchronous GoogleGenAI constructor errors are reported and Start can retry", async () => {
  let attempts = 0;
  let socket = null;
  class FlakyGoogleGenAI {
    constructor() {
      attempts++;
      if (attempts === 1) throw new Error("SDK initialization failed");
      this.live = {
        apiClient: { getWebsocketBaseUrl: () => "wss://generativelanguage.googleapis.com/" },
        connect: (params) =>
          new Promise((resolve) => {
            socket = {
              params,
              resolve,
              sent: [],
              sendRealtimeInput(message) {
                this.sent.push(message);
              },
              close() {},
            };
          }),
      };
    }
  }
  const app = createApp({ savedKey: "saved-key", googleGenAI: FlakyGoogleGenAI });
  await app.waitForStatus(/Failed: SDK initialization failed/);
  assert.equal(attempts, 1);
  assert.equal(socket, null);
  assert.match(app.elements.status.textContent, /Failed: SDK initialization failed/);
  const starting = app.elements.toggleTranscription.onclick();
  assert.equal(attempts, 2);
  assert.ok(socket);
  socket.resolve(socket);
  socket.params.callbacks.onmessage({ setupComplete: {} });
  await starting;
  assert.equal(app.worklets.length, 1);
});

test("saving or clearing the key replaces or closes the preconnection", async () => {
  const app = createApp({ savedKey: "old-key" });
  const old = app.sockets[0];
  app.elements.apiKey.value = "new-key";
  app.elements.saveKey.onclick();
  assert.equal(old.readyState, 3);
  assert.equal(app.sockets[1].apiKey, "new-key");
  app.elements.clearKey.onclick();
  assert.equal(app.sockets[1].readyState, 3);
  await Promise.all([old.closed.promise, app.sockets[1].closed.promise]);
  assert.equal(app.elements.status.textContent, "Not started");
});

test("stopping while preconnection setup is pending closes it and releases the microphone", async () => {
  const app = createApp({ savedKey: "saved-key" });
  const starting = app.elements.toggleTranscription.onclick();
  await app.workletLoaded;
  assert.equal(app.track.stopped, false);
  app.elements.toggleTranscription.onclick();
  await starting;
  assert.equal(app.sockets[0].readyState, 3);
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.sourceLanguageOptions.disabled, false);
  assert.equal(app.elements.targetLanguage.disabled, false);
  assert.equal(app.elements.status.textContent, "Stopped");
});

test("waits for setup, separates transcripts, and flushes before closing", async () => {
  const app = createApp();
  const starting = app.elements.toggleTranscription.onclick();
  await app.workletLoaded;
  const ws = app.sockets[0];
  assert.ok(ws);
  ws.open();
  assert.deepEqual(JSON.parse(JSON.stringify(ws.config.inputAudioTranscription)), { languageCodes: ["ja"] });
  assert.deepEqual(JSON.parse(JSON.stringify(ws.config.translationConfig)), { targetLanguageCode: "zh-Hant" });
  assert.deepEqual(Array.from(ws.config.responseModalities), ["AUDIO"]);
  assert.equal(app.worklets.length, 0);
  ws.message({ setupComplete: {} });
  await starting;
  assert.equal(app.worklets.length, 1);
  assert.equal(app.elements.toggleTranscription.title, "Stop transcription");
  assert.equal(app.workletBlobs[0].type, "text/javascript");
  assert.equal(await app.workletBlobs[0].text(), workletCode);
  assert.deepEqual(app.workletModuleUrls, ["blob:test"]);
  ws.message({
    serverContent: {
      inputTranscription: { text: "こんにちは" },
      outputTranscription: { text: "你好" },
    },
  });
  const block = app.elements.result.children[0];
  assert.equal(block.children[0].textContent, "Original");
  assert.equal(block.children[1].textContent, "こんにちは");
  assert.equal(block.children[3].textContent, "你好");
  app.elements.toggleTranscription.onclick();
  assert.equal(app.track.stopped, true);
  assert.equal(app.worklets[0].lastMessage, "flush");
  app.elements.toggleTranscription.onclick();
  assert.equal(app.timers.size, 1);
  app.worklets[0].port.onmessage({ data: { audio: new Uint8Array([0, 0]).buffer } });
  app.worklets[0].port.onmessage({ data: { done: true } });
  assert.equal(ws.sent[0].audio.mimeType, "audio/pcm;rate=16000");
  assert.equal(ws.sent[1].audioStreamEnd, true);
  assert.equal(app.timers.size, 1);
  [...app.timers.values()][0]();
  assert.equal(ws.readyState, 3);
  assert.equal(app.elements.toggleTranscription.title, "Start transcription");
});

test("stopping while permission is pending releases the eventual stream", async () => {
  const app = createApp({ pendingMicrophone: true });
  const starting = app.elements.toggleTranscription.onclick();
  await app.waitForStatus(/Requesting microphone permission/);
  app.elements.toggleTranscription.onclick();
  app.resolveMicrophone(app.stream);
  await starting;
  assert.equal(app.track.stopped, true);
  assert.equal(app.sockets.length, 1);
  assert.equal(app.sockets[0].readyState, 3);
  assert.equal(app.elements.toggleTranscription.title, "Start transcription");
});

test("unexpected socket closure releases the microphone and reports failure", async () => {
  const app = createApp();
  const starting = app.elements.toggleTranscription.onclick();
  const ws = app.sockets[0];
  ws.open();
  ws.message({ setupComplete: {} });
  await starting;
  ws.close(1006);
  await app.waitForStatus(/Connection interrupted \(1006\)/);
  assert.equal(app.track.stopped, true);
  assert.match(app.elements.status.textContent, /Connection interrupted \(1006\)/);
  assert.equal(app.elements.toggleTranscription.title, "Start transcription");
});

test("goAway reconnects active capture and continues the same transcript without sending gap audio", async () => {
  const app = createApp();
  const starting = app.elements.toggleTranscription.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  const firstWorklet = app.worklets[0];
  const audio = { audio: new Uint8Array([0, 0]).buffer };
  firstWorklet.port.onmessage({ data: audio });
  first.message({ serverContent: { inputTranscription: { text: "before" } } });
  first.message({ goAway: {} });
  first.message({ serverContent: { outputTranscription: { text: "final" } } });
  assert.equal(first.sent.length, 1);
  assert.match(app.elements.status.textContent, /ending soon/);

  first.close(1000, "Go away");
  const second = await app.waitForSocket(1);
  assert.equal(firstWorklet.disconnected, true);
  assert.equal(firstWorklet.port.onmessage, null);
  assert.equal(app.track.stopped, false);
  assert.equal(app.microphoneRequests, 1);
  assert.match(app.elements.status.textContent, /Reconnecting.*lost/);
  assert.equal(second.apiKey, first.apiKey);
  assert.deepEqual(second.config.inputAudioTranscription, first.config.inputAudioTranscription);
  assert.deepEqual(second.config.translationConfig, first.config.translationConfig);
  await second.open();
  assert.equal(app.worklets.length, 1);
  assert.equal(second.sent.length, 0);
  second.message({ setupComplete: {} });
  await app.waitForStatus(/Transcribing.*lost/);
  assert.equal(app.worklets.length, 2);
  app.worklets[1].port.onmessage({ data: audio });
  second.message({ serverContent: { inputTranscription: { text: " after" } } });
  assert.equal(second.sent.length, 1);
  assert.equal(app.elements.result.children.length, 1);
  assert.equal(app.elements.result.children[0].children[1].textContent, "before after");
  assert.equal(app.elements.result.children[0].children[3].textContent, "final");
  assert.match(app.elements.status.textContent, /Transcribing.*lost/);
});

test("Stop cancels recovery even when the SDK ignores abort and closes a late connection", async () => {
  const app = createApp({ ignoreConnectionAbort: true });
  const starting = app.elements.toggleTranscription.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  first.close(1000);
  const second = await app.waitForSocket(1);
  app.elements.toggleTranscription.onclick();
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.toggleTranscription.title, "Start transcription");
  assert.equal(app.elements.status.textContent, "Stopped");
  second.open();
  second.message({ setupComplete: {} });
  await second.closed.promise;
  assert.equal(second.readyState, 3);
  assert.equal(app.worklets.length, 1);
  assert.equal(app.elements.status.textContent, "Stopped");
});

test("Stop after goAway but before close does not reconnect", async () => {
  const app = createApp();
  const starting = app.elements.toggleTranscription.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  app.elements.toggleTranscription.onclick();
  first.close(1000);
  await first.closed.promise;
  assert.equal(app.sockets.length, 1);
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.status.textContent, "Stopped");
});

test("Stop cancels a recovery before the replacement connection is created", async () => {
  const app = createApp();
  const starting = app.elements.toggleTranscription.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  const interrupted = app.waitForStatus(/Connection interrupted/);
  first.close(1000);
  // The status resolves before onclose queues the reconnection microtask.
  await interrupted;
  app.elements.toggleTranscription.onclick();
  await first.closed.promise;
  assert.equal(app.sockets.length, 1);
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.status.textContent, "Stopped");
});

test("reconnection failure releases capture and reports the error", async () => {
  const app = createApp();
  const starting = app.elements.toggleTranscription.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  first.close(1000);
  const second = await app.waitForSocket(1);
  second.close(1006, "offline");
  await app.waitForStatus(/Reconnection failed/);
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.toggleTranscription.title, "Start transcription");
  assert.match(app.elements.status.textContent, /Reconnection failed:.*offline/);
});

test("reconnection timeout releases capture and reports the error", async () => {
  const app = createApp();
  const starting = app.elements.toggleTranscription.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  first.close(1000);
  await app.waitForSocket(1);
  assert.equal(app.timers.size, 1);
  [...app.timers.values()][0]();
  await app.waitForStatus(/Reconnection failed/);
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.toggleTranscription.title, "Start transcription");
  assert.match(app.elements.status.textContent, /Reconnection failed: Timed out/);
});

test("goAway while starting waits for the replacement connection", async () => {
  const app = createApp({ pendingMicrophone: true });
  const starting = app.elements.toggleTranscription.onclick();
  const first = app.sockets[0];
  await first.open();
  first.message({ setupComplete: {} });
  first.message({ goAway: {} });
  first.close(1000);
  const second = await app.waitForSocket(1);
  app.resolveMicrophone(app.stream);
  await app.workletLoaded;
  assert.equal(app.worklets.length, 0);
  assert.match(app.elements.status.textContent, /Reconnecting/);
  second.open();
  second.message({ setupComplete: {} });
  await starting;
  assert.equal(app.worklets.length, 1);
  assert.equal(app.microphoneRequests, 1);
  assert.match(app.elements.status.textContent, /Transcribing.*lost/);
});

test("reconnect completing before the microphone is ready reports waiting status", async () => {
  const app = createApp({ pendingMicrophone: true });
  const starting = app.elements.toggleTranscription.onclick();
  const first = app.sockets[0];
  await first.open();
  first.message({ setupComplete: {} });
  first.message({ goAway: {} });
  first.close(1000);
  const second = await app.waitForSocket(1);
  second.open();
  second.message({ setupComplete: {} });
  await app.waitForStatus(/waiting for microphone setup/);
  assert.match(app.elements.status.textContent, /waiting for microphone setup/);
  assert.equal(app.worklets.length, 0);
  app.resolveMicrophone(app.stream);
  await starting;
  assert.equal(app.worklets.length, 1);
  assert.match(app.elements.status.textContent, /Transcribing.*lost/);
});

test("stopping recovery unblocks a pending start even if the SDK ignores abort", async () => {
  const app = createApp({ ignoreConnectionAbort: true });
  const starting = app.elements.toggleTranscription.onclick();
  await app.workletLoaded;
  const first = app.sockets[0];
  first.open();
  first.message({ goAway: {} });
  first.close(1000);
  await app.waitForSocket(1);
  assert.equal(app.sockets.length, 2);
  app.elements.toggleTranscription.onclick();
  await starting;
  assert.equal(app.track.stopped, true);
  assert.equal(app.worklets.length, 0);
  assert.equal(app.elements.status.textContent, "Stopped");
});

test("goAway recovery works with the browser SDK and a fake WebSocket", async () => {
  const { GoogleGenAI } = await import("@google/genai/web");
  const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  const socketEvents = observableList();
  const sockets = socketEvents.items;
  class WebSocket {
    constructor() {
      this.sent = [];
      this.setupSent = signal();
      this.closed = signal();
      this.ready = signal();
      socketEvents.add(this);
    }
    set onmessage(handler) {
      this.messageHandler = handler;
      this.ready.resolve();
    }
    send(message) {
      const data = JSON.parse(message);
      this.sent.push(data);
      if (data.setup) this.setupSent.resolve();
    }
    open() {
      this.onopen({});
    }
    message(data) {
      this.messageHandler({ data: JSON.stringify(data) });
    }
    close() {
      this.isClosed = true;
      this.closed.resolve();
      queueMicrotask(() => this.onclose({ code: 1000, reason: "" }));
    }
  }
  globalThis.WebSocket = WebSocket;
  try {
    const app = createApp({ googleGenAI: GoogleGenAI });
    const starting = app.elements.toggleTranscription.onclick();
    const first = sockets[0];
    await first.ready.promise;
    first.open();
    await first.setupSent.promise;
    first.message({ setupComplete: {} });
    await starting;
    first.message({ goAway: { timeLeft: "1s" } });
    first.close();
    const second = await socketEvents.waitFor(1);
    assert.equal(sockets.length, 2);
    await second.ready.promise;
    second.open();
    await second.setupSent.promise;
    second.message({ setupComplete: {} });
    await app.waitForStatus(/Transcribing.*lost/);
    assert.equal(app.worklets.length, 2);
    app.worklets[1].port.onmessage({ data: { audio: new Uint8Array([0, 0]).buffer } });
    assert.equal(second.sent[1].realtimeInput.audio.mimeType, "audio/pcm;rate=16000");
    second.message({ serverContent: { outputTranscription: { text: "resumed" } } });
    assert.equal(app.elements.result.children[0].children[3].textContent, "resumed");
    second.message({ goAway: { timeLeft: "1s" } });
    second.close();
    const third = await socketEvents.waitFor(2);
    app.elements.toggleTranscription.onclick();
    assert.equal(app.track.stopped, true);
    await third.ready.promise;
    third.open();
    await third.setupSent.promise;
    third.message({ setupComplete: {} });
    await third.closed.promise;
    assert.equal(third.isClosed, true);
    assert.equal(app.worklets.length, 2);
    assert.equal(app.elements.status.textContent, "Stopped");
  } finally {
    if (originalWebSocket) Object.defineProperty(globalThis, "WebSocket", originalWebSocket);
    else delete globalThis.WebSocket;
  }
});
