const LIVE_MODEL = "gemini-4-live-translate";
const FLUSH_TIMEOUT_MS = 7000;
const FINAL_RESULT_TIMEOUT_MS = 5000;

export function createSessionController({ ui, GoogleGenAI, workletCode, env = globalThis }) {
  const { window, navigator, AbortController, AudioWorkletNode, Blob, URL } = env;
  let active = null;
  let prepared = null;

  function isActive(session) {
    return active === session;
  }
  function isCurrent(session) {
    return isActive(session) || prepared === session;
  }
  function stopCapture(session) {
    if (session.source) {
      session.source.disconnect();
      session.source = null;
    }
    if (session.stream) {
      session.stream.getTracks().forEach((track) => {
        track.stop();
      });
      session.stream = null;
    }
  }
  function cleanup(session) {
    if (session.timer) env.clearTimeout(session.timer);
    if (session.setupTimer) env.clearTimeout(session.setupTimer);
    if (session.idleTimer) env.clearTimeout(session.idleTimer);
    stopCapture(session);
    if (session.processor) {
      session.processor.port.onmessage = null;
      session.processor.disconnect();
      session.processor = null;
    }
    if (session.gain) {
      session.gain.disconnect();
      session.gain = null;
    }
    if (session.abortController) {
      session.abortController.abort();
      session.abortController = null;
    }
    if (session.live) {
      const live = session.live;
      session.live = null;
      session.liveConnected = false;
      live.close();
    }
    if (session.audioCtx && session.audioCtx.state !== "closed") {
      session.audioCtx.close().catch((err) => ui.log("Failed to close audio: " + err.message));
    }
    if (isActive(session)) {
      active = null;
      ui.setActive(false);
    }
    if (prepared === session) prepared = null;
  }
  function fail(session, message) {
    if (!isCurrent(session)) return;
    cleanup(session);
    ui.setStatus("Failed: " + message);
  }
  function prepareConnection(key) {
    if (prepared) cleanup(prepared);
    const session = {
      key,
      languages: ui.selectedSourceLanguages(),
      targetLanguage: ui.targetLanguage(),
      stopping: false,
    };
    prepared = session;
    ui.setStatus("Preconnecting to Gemini...");
    session.connection = connect(session, key)
      .then(() => {
        if (prepared !== session) return;
        ui.setStatus("Connected and ready to start transcription.");
        session.idleTimer = env.setTimeout(() => {
          if (prepared !== session) return;
          cleanup(session);
          ui.setStatus("The preconnection expired; it will reconnect when you start.");
        }, 90000);
      })
      .catch((err) => fail(session, err.message));
    return session;
  }
  function sendAudio(session, buffer) {
    if (!isActive(session) || !session.liveConnected || !session.live) return;
    const bytes = new Uint8Array(buffer);
    const base64 = env.btoa(String.fromCharCode(...bytes));
    session.live.sendRealtimeInput({ audio: { data: base64, mimeType: "audio/pcm;rate=16000" } });
  }
  function connect(session, apiKey) {
    const client = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } });
    const liveApiClient = client.live.apiClient;
    const getWebsocketBaseUrl = liveApiClient.getWebsocketBaseUrl.bind(liveApiClient);
    // The SDK serializes the host with a trailing slash, then appends another before /ws.
    liveApiClient.getWebsocketBaseUrl = () => getWebsocketBaseUrl().replace(/\/+$/, "");
    const abortController = new AbortController();
    session.abortController = abortController;
    return new Promise((resolve, reject) => {
      let setupComplete = false;
      let liveConnected = false;
      const resolveWhenReady = () => {
        if (!setupComplete || !liveConnected) return;
        env.clearTimeout(session.setupTimer);
        session.setupTimer = null;
        resolve();
      };
      session.setupTimer = env.setTimeout(() => {
        abortController.abort();
        reject(new Error("Timed out waiting for Gemini setup."));
      }, 15000);
      client.live
        .connect({
          model: LIVE_MODEL,
          config: {
            abortSignal: abortController.signal,
            responseModalities: ["AUDIO"],
            inputAudioTranscription: session.languages.length ? { languageCodes: session.languages } : {},
            outputAudioTranscription: {},
            translationConfig: { targetLanguageCode: session.targetLanguage },
          },
          callbacks: {
            onopen: () => {
              session.liveConnected = true;
            },
            onmessage: (msg) => {
              if (!isCurrent(session)) return;
              if (msg.setupComplete) {
                setupComplete = true;
                resolveWhenReady();
              }
              if (msg.goAway) {
                if (prepared === session) {
                  cleanup(session);
                  ui.setStatus("The preconnection is ending; it will reconnect when you start.");
                  return;
                }
                ui.setStatus("The connection is ending soon. Stop and start again.");
              }
              ui.appendTranscriptions(session.result, msg.serverContent);
            },
            onerror: (event) => {
              env.console.error("Gemini Live API error", event);
              ui.log("Gemini Live API error: " + (event.message || "check the connection status."));
            },
            onclose: (event) => {
              session.liveConnected = false;
              ui.log("Gemini Live API closed code=" + event.code + " reason=" + event.reason);
              if (!setupComplete)
                reject(new Error("Connection closed before setup completed (" + event.code + ") " + event.reason));
              else if (isCurrent(session)) {
                if (session.stopping && event.code === 1000) {
                  cleanup(session);
                  ui.setStatus("Stopped");
                } else fail(session, "Connection interrupted (" + event.code + ") " + event.reason);
              }
            },
          },
        })
        .then(
          (live) => {
            session.live = live;
            if (session.abortController === abortController) session.abortController = null;
            liveConnected = true;
            if (!isCurrent(session)) {
              session.live = null;
              session.liveConnected = false;
              live.close();
              return;
            }
            resolveWhenReady();
          },
          (err) => {
            env.clearTimeout(session.setupTimer);
            session.setupTimer = null;
            if (session.abortController === abortController) session.abortController = null;
            reject(err);
          },
        );
    });
  }
  async function start() {
    if (active) return;
    const apiKey = ui.apiKey();
    if (!apiKey) return ui.alertMissingKey();
    ui.clearDebug();
    if (
      prepared &&
      (prepared.key !== apiKey ||
        prepared.languages.join(",") !== ui.selectedSourceLanguages().join(",") ||
        prepared.targetLanguage !== ui.targetLanguage())
    )
      cleanup(prepared);
    const session = prepared || prepareConnection(apiKey);
    prepared = null;
    active = session;
    if (session.idleTimer) {
      env.clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    session.result = ui.addResult();
    ui.setActive(true);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone unavailable; use HTTPS or localhost.");
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) throw new Error("This browser does not support Web Audio.");
      session.audioCtx = new AudioContextClass();
      if (session.audioCtx.state === "suspended") await session.audioCtx.resume();
      if (!isActive(session)) return;
      ui.setStatus("Requesting microphone permission...");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      if (!isActive(session)) {
        stream.getTracks().forEach((track) => {
          track.stop();
        });
        return;
      }
      session.stream = stream;
      ui.log(
        "Microphone: " +
          (stream.getAudioTracks()[0]?.label || "") +
          ", audio sample rate: " +
          session.audioCtx.sampleRate,
      );
      if (!session.audioCtx.audioWorklet)
        throw new Error("This browser does not support AudioWorklet, or it is unavailable; use HTTPS or localhost.");
      const workletUrl = URL.createObjectURL(new Blob([workletCode], { type: "text/javascript" }));
      try {
        await session.audioCtx.audioWorklet.addModule(workletUrl);
      } finally {
        URL.revokeObjectURL(workletUrl);
      }
      if (!isActive(session)) return;
      ui.setStatus("Connecting to Gemini...");
      await session.connection;
      if (!isActive(session)) return;
      session.source = session.audioCtx.createMediaStreamSource(stream);
      session.processor = new AudioWorkletNode(session.audioCtx, "pcm-capture");
      session.processor.onprocessorerror = () => fail(session, "Audio processing failed.");
      session.processor.port.onmessage = (e) => {
        if (!isActive(session)) return;
        if (e.data.audio) sendAudio(session, e.data.audio);
        if (e.data.done && session.stopping) {
          if (session.liveConnected && session.live) {
            session.live.sendRealtimeInput({ audioStreamEnd: true });
            env.clearTimeout(session.timer);
            session.timer = env.setTimeout(() => {
              if (isActive(session)) {
                cleanup(session);
                ui.setStatus("Stopped");
              }
            }, FINAL_RESULT_TIMEOUT_MS);
          } else {
            cleanup(session);
            ui.setStatus("Stopped");
          }
        }
      };
      session.gain = session.audioCtx.createGain();
      session.gain.gain.value = 0;
      session.source.connect(session.processor);
      session.processor.connect(session.gain);
      session.gain.connect(session.audioCtx.destination);
      ui.setStatus("Transcribing...");
    } catch (err) {
      env.console.error(err);
      fail(session, err.message);
    }
  }
  function stop() {
    const session = active;
    if (!session || session.stopping) return;
    session.stopping = true;
    stopCapture(session);
    if (session.processor && session.liveConnected && session.live) {
      ui.setStatus("Receiving the final translation...");
      session.processor.port.postMessage("flush");
      session.timer = env.setTimeout(() => {
        if (isActive(session)) {
          cleanup(session);
          ui.setStatus("Stopped");
        }
      }, FLUSH_TIMEOUT_MS);
    } else {
      cleanup(session);
      ui.setStatus("Stopped");
    }
  }
  return {
    start,
    stop,
    prepareConnection,
    isActive: () => active !== null,
    isPreparedForKey: (key) => prepared !== null && prepared.key === key,
    clearPrepared: () => {
      if (prepared) {
        cleanup(prepared);
        ui.setStatus("Not started");
      }
    },
  };
}
