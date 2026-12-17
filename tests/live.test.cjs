const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const languageData = require("../src/languages.js");
const { createSessionController } = require("../src/session.js");
const { createUI } = require("../src/ui.js");
const workletCode = fs.readFileSync(require("node:path").join(__dirname, "../src/pcm-capture.mjs"), "utf8");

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

function createApp({
  googleGenAI = null,
  pendingMicrophone = false,
  ignoreConnectionAbort = false,
  savedKey = null,
  savedLanguage = null,
  savedLanguages = null,
  savedTarget = null,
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
    "sourceLanguages",
    "sourceLanguageOptions",
    "sourceLanguageLabel",
    "sourceLanguageSummary",
    "autoDetect",
    "targetLanguage",
    "start",
    "stop",
    "status",
    "debug",
    "result",
  ]) {
    elements[id] = element(id === "targetLanguage" ? "select" : id === "sourceLanguageOptions" ? "fieldset" : "div");
  }
  elements.settingsPage.hidden = true;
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
  elements.sourceLanguages.contains = (target) =>
    [
      elements.sourceLanguages,
      elements.sourceLanguageSummary,
      elements.sourceLanguageOptions,
      elements.autoDetect,
      ...sourceOptions,
    ].includes(target);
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
  let nextTimer = 0;
  const sockets = [];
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
    }
    open() {
      this.opened = true;
      this.readyState = 1;
      this.callbacks.onopen?.();
      this.resolve(this.session);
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
          connection.websocketBaseUrl = this.live.apiClient.getWebsocketBaseUrl();
          connection.apiVersion = this.apiVersion;
          sockets.push(connection);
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
  if (savedLanguage !== null) storage.set("source_language", savedLanguage);
  if (savedLanguages !== null) storage.set("source_languages", savedLanguages);
  if (savedTarget !== null) storage.set("target_language", savedTarget);
  let microphoneRequests = 0;
  const documentListeners = {};
  const context = {
    document: {
      getElementById: (id) => elements[id],
      createElement: element,
      addEventListener: (type, listener) => {
        documentListeners[type] = listener;
      },
    },
    window: { AudioContext },
    navigator: {
      mediaDevices: {
        getUserMedia: () => {
          microphoneRequests++;
          return microphone;
        },
      },
    },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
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
      revokeObjectURL() {},
    },
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
    setTimeout: (fn) => {
      const id = ++nextTimer;
      timers.set(id, fn);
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
    elements,
    sourceOptions,
    documentListeners,
    track,
    stream,
    sockets,
    worklets,
    workletBlobs,
    workletModuleUrls,
    timers,
    resolveMicrophone,
    storage,
    alerts,
    window: context.window,
    get microphoneRequests() {
      return microphoneRequests;
    },
  };
}

async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

test("source language menu closes only when clicking outside", () => {
  const app = createApp();
  app.elements.sourceLanguages.open = true;
  app.documentListeners.click({ target: app.sourceOptions[0] });
  assert.equal(app.elements.sourceLanguages.open, true);
  app.documentListeners.click({ target: app.elements.targetLanguage });
  assert.equal(app.elements.sourceLanguages.open, false);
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
  assert.equal(app.alerts.at(-1), "Saved.");
  app.elements.closeSettings.onclick();
  assert.equal(app.elements.settingsPage.hidden, true);
  assert.equal(app.elements.mainPage.hidden, false);
  assert.equal(app.elements.openSettings.hidden, false);
  app.elements.apiKey.value = "";
  app.window.onload();
  assert.equal(app.elements.apiKey.value, "saved-key");
  app.elements.clearKey.onclick();
  assert.equal(app.storage.has("gemini_api_key"), false);
  assert.equal(app.elements.apiKey.value, "");
  app.elements.start.onclick();
  assert.match(app.alerts.at(-1), /Settings/);
  assert.equal(app.sockets[0].readyState, 3);
});

test("preconnects on load without microphone access and reuses the selected languages", async () => {
  const app = createApp({ savedKey: "saved-key", savedLanguage: "en-US", savedTarget: "ko" });
  app.window.onload();
  assert.equal(app.microphoneRequests, 0);
  assert.equal(app.sockets.length, 1);
  const ws = app.sockets[0];
  assert.equal(ws.websocketBaseUrl, "wss://generativelanguage.googleapis.com");
  assert.equal(ws.apiVersion, "v1beta");
  ws.open();
  assert.deepEqual(JSON.parse(JSON.stringify(ws.config.inputAudioTranscription)), { languageCodes: ["en-US"] });
  assert.equal(ws.config.translationConfig.targetLanguageCode, "ko");
  ws.message({ setupComplete: {} });
  await settle();
  assert.match(app.elements.status.textContent, /Connected/);
  const starting = app.elements.start.onclick();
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
  app.window.onload();
  const old = app.sockets[0];
  app.elements.autoDetect.onclick();
  assert.equal(old.readyState, 3);
  assert.equal(app.storage.get("source_languages"), "");
  const ws = app.sockets[1];
  ws.open();
  assert.deepEqual(JSON.parse(JSON.stringify(ws.config.inputAudioTranscription)), {});
  ws.message({ setupComplete: {} });
  await settle();
  assert.match(app.elements.status.textContent, /Connected/);
});

test("multiple source languages are persisted, restored, and sent as hints", async () => {
  const app = createApp({ savedKey: "saved-key" });
  app.window.onload();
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
  await settle();
  const restored = createApp({ savedKey: "saved-key", savedLanguages: app.storage.get("source_languages") });
  restored.window.onload();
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
  app.window.onload();
  const selected = app.sourceOptions
    .filter((option) => option.checked)
    .map((option) => option.value)
    .sort();
  assert.deepEqual(selected, ["de", "en-US", "es", "fr", "it", "ja", "ko", "pt-BR", "zh-Hans", "zh-Hant"]);
});

test("target changes update persisted settings and replace the connection", async () => {
  const app = createApp({ savedKey: "saved-key" });
  app.window.onload();
  app.elements.targetLanguage.value = "en";
  app.elements.targetLanguage.onchange();
  assert.equal(app.sockets[0].readyState, 3);
  assert.equal(app.storage.get("target_language"), "en");
  const ws = app.sockets[1];
  ws.open();
  assert.deepEqual(JSON.parse(JSON.stringify(ws.config.inputAudioTranscription)), { languageCodes: ["ja"] });
  assert.equal(ws.config.translationConfig.targetLanguageCode, "en");
  ws.message({ setupComplete: {} });
  await settle();
  assert.match(app.elements.status.textContent, /Connected/);
});

test("expired preconnection is closed and Start establishes a new one", async () => {
  const app = createApp({ savedKey: "saved-key" });
  app.window.onload();
  const old = app.sockets[0];
  old.open();
  old.message({ setupComplete: {} });
  await settle();
  assert.equal(app.timers.size, 1);
  [...app.timers.values()][0]();
  assert.equal(old.readyState, 3);
  assert.match(app.elements.status.textContent, /reconnect/);
  const starting = app.elements.start.onclick();
  await settle();
  const ws = app.sockets[1];
  ws.open();
  ws.message({ setupComplete: {} });
  await starting;
  assert.equal(app.worklets.length, 1);
});

test("preconnection failures are reported and Start can retry", async () => {
  const app = createApp({ savedKey: "saved-key" });
  app.window.onload();
  app.sockets[0].close(1006);
  await settle();
  assert.match(app.elements.status.textContent, /Failed/);
  const starting = app.elements.start.onclick();
  await settle();
  const ws = app.sockets[1];
  ws.open();
  ws.message({ setupComplete: {} });
  await starting;
  assert.equal(app.worklets.length, 1);
});

test("saving or clearing the key replaces or closes the preconnection", async () => {
  const app = createApp({ savedKey: "old-key" });
  app.window.onload();
  const old = app.sockets[0];
  app.elements.apiKey.value = "new-key";
  app.elements.saveKey.onclick();
  assert.equal(old.readyState, 3);
  assert.equal(app.sockets[1].apiKey, "new-key");
  app.elements.clearKey.onclick();
  assert.equal(app.sockets[1].readyState, 3);
  await settle();
  assert.equal(app.elements.status.textContent, "Not started");
});

test("stopping while preconnection setup is pending closes it and releases the microphone", async () => {
  const app = createApp({ savedKey: "saved-key" });
  app.window.onload();
  const starting = app.elements.start.onclick();
  await settle();
  assert.equal(app.track.stopped, false);
  app.elements.stop.onclick();
  await starting;
  assert.equal(app.sockets[0].readyState, 3);
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.sourceLanguageOptions.disabled, false);
  assert.equal(app.elements.targetLanguage.disabled, false);
  assert.equal(app.elements.status.textContent, "Stopped");
});

test("waits for setup, separates transcripts, and flushes before closing", async () => {
  const app = createApp();
  const starting = app.elements.start.onclick();
  await settle();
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
  app.elements.stop.onclick();
  assert.equal(app.track.stopped, true);
  assert.equal(app.worklets[0].lastMessage, "flush");
  app.worklets[0].port.onmessage({ data: { audio: new Uint8Array([0, 0]).buffer } });
  app.worklets[0].port.onmessage({ data: { done: true } });
  assert.equal(ws.sent[0].audio.mimeType, "audio/pcm;rate=16000");
  assert.equal(ws.sent[1].audioStreamEnd, true);
  assert.equal(app.timers.size, 1);
  [...app.timers.values()][0]();
  assert.equal(ws.readyState, 3);
  assert.equal(app.elements.start.disabled, false);
});

test("stopping while permission is pending releases the eventual stream", async () => {
  const app = createApp({ pendingMicrophone: true });
  const starting = app.elements.start.onclick();
  await settle();
  app.elements.stop.onclick();
  app.resolveMicrophone(app.stream);
  await starting;
  assert.equal(app.track.stopped, true);
  assert.equal(app.sockets.length, 1);
  assert.equal(app.sockets[0].readyState, 3);
  assert.equal(app.elements.start.disabled, false);
});

test("unexpected socket closure releases the microphone and reports failure", async () => {
  const app = createApp();
  const starting = app.elements.start.onclick();
  await settle();
  const ws = app.sockets[0];
  ws.open();
  ws.message({ setupComplete: {} });
  await starting;
  ws.close(1006);
  await settle();
  assert.equal(app.track.stopped, true);
  assert.match(app.elements.status.textContent, /Connection interrupted \(1006\)/);
  assert.equal(app.elements.start.disabled, false);
});

test("goAway reconnects active capture and continues the same transcript without sending gap audio", async () => {
  const app = createApp();
  const starting = app.elements.start.onclick();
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
  await settle();
  assert.equal(firstWorklet.disconnected, true);
  assert.equal(firstWorklet.port.onmessage, null);
  assert.equal(app.track.stopped, false);
  assert.equal(app.microphoneRequests, 1);
  assert.match(app.elements.status.textContent, /Reconnecting.*lost/);
  const second = app.sockets[1];
  assert.equal(second.apiKey, first.apiKey);
  assert.deepEqual(second.config.inputAudioTranscription, first.config.inputAudioTranscription);
  assert.deepEqual(second.config.translationConfig, first.config.translationConfig);
  second.open();
  await settle();
  assert.equal(app.worklets.length, 1);
  assert.equal(second.sent.length, 0);
  second.message({ setupComplete: {} });
  await settle();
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
  const starting = app.elements.start.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  first.close(1000);
  await settle();
  const second = app.sockets[1];
  app.elements.stop.onclick();
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.start.disabled, false);
  assert.equal(app.elements.status.textContent, "Stopped");
  second.open();
  second.message({ setupComplete: {} });
  await settle();
  assert.equal(second.readyState, 3);
  assert.equal(app.worklets.length, 1);
  assert.equal(app.elements.status.textContent, "Stopped");
});

test("Stop after goAway but before close does not reconnect", async () => {
  const app = createApp();
  const starting = app.elements.start.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  app.elements.stop.onclick();
  first.close(1000);
  await settle();
  assert.equal(app.sockets.length, 1);
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.status.textContent, "Stopped");
});

test("Stop cancels a recovery before the replacement connection is created", async () => {
  const app = createApp();
  const starting = app.elements.start.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  first.close(1000);
  await Promise.resolve();
  app.elements.stop.onclick();
  await settle();
  assert.equal(app.sockets.length, 1);
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.status.textContent, "Stopped");
});

test("reconnection failure releases capture and reports the error", async () => {
  const app = createApp();
  const starting = app.elements.start.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  first.close(1000);
  await settle();
  app.sockets[1].close(1006, "offline");
  await settle();
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.start.disabled, false);
  assert.match(app.elements.status.textContent, /Reconnection failed:.*offline/);
});

test("reconnection timeout releases capture and reports the error", async () => {
  const app = createApp();
  const starting = app.elements.start.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await starting;
  first.message({ goAway: {} });
  first.close(1000);
  await settle();
  assert.equal(app.timers.size, 1);
  [...app.timers.values()][0]();
  await settle();
  assert.equal(app.track.stopped, true);
  assert.equal(app.elements.start.disabled, false);
  assert.match(app.elements.status.textContent, /Reconnection failed: Timed out/);
});

test("goAway while starting waits for the replacement connection", async () => {
  const app = createApp({ pendingMicrophone: true });
  const starting = app.elements.start.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await settle();
  first.message({ goAway: {} });
  first.close(1000);
  await settle();
  app.resolveMicrophone(app.stream);
  await settle();
  assert.equal(app.worklets.length, 0);
  assert.match(app.elements.status.textContent, /Reconnecting/);
  const second = app.sockets[1];
  second.open();
  second.message({ setupComplete: {} });
  await starting;
  assert.equal(app.worklets.length, 1);
  assert.equal(app.microphoneRequests, 1);
  assert.match(app.elements.status.textContent, /Transcribing.*lost/);
});

test("reconnect completing before the microphone is ready reports waiting status", async () => {
  const app = createApp({ pendingMicrophone: true });
  const starting = app.elements.start.onclick();
  const first = app.sockets[0];
  first.open();
  first.message({ setupComplete: {} });
  await settle();
  first.message({ goAway: {} });
  first.close(1000);
  await settle();
  const second = app.sockets[1];
  second.open();
  second.message({ setupComplete: {} });
  await settle();
  assert.match(app.elements.status.textContent, /waiting for microphone setup/);
  assert.equal(app.worklets.length, 0);
  app.resolveMicrophone(app.stream);
  await starting;
  assert.equal(app.worklets.length, 1);
  assert.match(app.elements.status.textContent, /Transcribing.*lost/);
});

test("stopping recovery unblocks a pending start even if the SDK ignores abort", async () => {
  const app = createApp({ ignoreConnectionAbort: true });
  const starting = app.elements.start.onclick();
  await settle();
  const first = app.sockets[0];
  first.open();
  first.message({ goAway: {} });
  first.close(1000);
  await settle();
  assert.equal(app.sockets.length, 2);
  app.elements.stop.onclick();
  await starting;
  assert.equal(app.track.stopped, true);
  assert.equal(app.worklets.length, 0);
  assert.equal(app.elements.status.textContent, "Stopped");
});

test("goAway recovery works with the browser SDK and a fake WebSocket", async () => {
  const { GoogleGenAI } = await import("@google/genai/web");
  const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  const sockets = [];
  class WebSocket {
    constructor() {
      this.sent = [];
      sockets.push(this);
    }
    send(message) {
      this.sent.push(JSON.parse(message));
    }
    open() {
      this.onopen({});
    }
    message(data) {
      this.onmessage({ data: JSON.stringify(data) });
    }
    close() {
      this.closed = true;
      queueMicrotask(() => this.onclose({ code: 1000, reason: "" }));
    }
  }
  globalThis.WebSocket = WebSocket;
  try {
    const app = createApp({ googleGenAI: GoogleGenAI });
    const starting = app.elements.start.onclick();
    const first = sockets[0];
    first.open();
    await new Promise(setImmediate);
    first.message({ setupComplete: {} });
    await starting;
    first.message({ goAway: { timeLeft: "1s" } });
    first.close();
    await new Promise(setImmediate);
    assert.equal(sockets.length, 2);
    const second = sockets[1];
    second.open();
    await new Promise(setImmediate);
    second.message({ setupComplete: {} });
    await new Promise(setImmediate);
    assert.equal(app.worklets.length, 2);
    app.worklets[1].port.onmessage({ data: { audio: new Uint8Array([0, 0]).buffer } });
    assert.equal(second.sent[1].realtimeInput.audio.mimeType, "audio/pcm;rate=16000");
    second.message({ serverContent: { outputTranscription: { text: "resumed" } } });
    assert.equal(app.elements.result.children[0].children[3].textContent, "resumed");
    second.message({ goAway: { timeLeft: "1s" } });
    second.close();
    await new Promise(setImmediate);
    const third = sockets[2];
    app.elements.stop.onclick();
    assert.equal(app.track.stopped, true);
    third.open();
    await new Promise(setImmediate);
    third.message({ setupComplete: {} });
    await new Promise(setImmediate);
    assert.equal(third.closed, true);
    assert.equal(app.worklets.length, 2);
    assert.equal(app.elements.status.textContent, "Stopped");
  } finally {
    if (originalWebSocket) Object.defineProperty(globalThis, "WebSocket", originalWebSocket);
    else delete globalThis.WebSocket;
  }
});
