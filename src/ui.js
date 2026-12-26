import { SOURCE_LANGUAGES, TARGET_LANGUAGES } from "./languages.js";
import { normalizeProxyUrl } from "./proxy.js";

const LEGACY_SOURCE_LANGUAGE_CODES = {
  "ja-JP": "ja",
  "zh-TW": "zh-Hant",
  "zh-CN": "zh-Hans",
  "ko-KR": "ko",
  "fr-FR": "fr",
  "de-DE": "de",
  "es-ES": "es",
  "it-IT": "it",
};

const AUTOSCROLL_THRESHOLD_PX = 120;

export function createUI(env = globalThis) {
  const { document, window, localStorage } = env;
  const $ = (id) => document.getElementById(id);
  const debugLines = [];
  function isNearPageBottom() {
    const root = document.scrollingElement || document.documentElement;
    if (!root || typeof window.innerHeight !== "number" || typeof window.scrollTo !== "function") return false;
    return root.scrollHeight - root.scrollTop - window.innerHeight <= AUTOSCROLL_THRESHOLD_PX;
  }
  function scrollToPageBottom() {
    const root = document.scrollingElement || document.documentElement;
    if (root) window.scrollTo(window.scrollX || 0, root.scrollHeight);
  }
  function log(t) {
    debugLines.push(String(t));
    if (debugLines.length > 200) debugLines.shift();
    $("debug").textContent = debugLines.join("\n");
    $("debug").scrollTop = $("debug").scrollHeight;
    env.console.log(t);
  }
  function setStatus(t) {
    $("status").textContent = t;
    log("[status] " + t);
  }
  let savedProxyUrl = "";
  function writeStorage(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (err) {
      log("Could not save " + key + ": " + err.message);
      return false;
    }
  }
  function removeStorage(key) {
    try {
      localStorage.removeItem(key);
      return true;
    } catch (err) {
      log("Could not clear " + key + ": " + err.message);
      return false;
    }
  }
  function currentProxyUrl() {
    return normalizeProxyUrl(savedProxyUrl);
  }
  function showNotice(el, message, isError = false) {
    el.textContent = message;
    el.hidden = false;
    el.className = isError ? "mt-2 text-sm text-[#b3261e]" : "mt-2 text-sm text-[#137333]";
  }
  function hideNotice(el) {
    el.hidden = true;
    el.textContent = "";
  }
  function showMainNotice(message) {
    $("mainNoticeText").textContent = message;
    $("mainNotice").hidden = false;
    $("mainNotice").scrollIntoView?.({ block: "nearest" });
  }
  function hideMainNotice() {
    $("mainNotice").hidden = true;
    $("mainNoticeText").textContent = "";
  }
  const sourceLanguageRows = [];
  for (const language of SOURCE_LANGUAGES) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    const name = document.createElement("span");
    input.type = "checkbox";
    input.value = language.code;
    input.checked = language.selectedByDefault === true;
    name.textContent = language.label;
    label.appendChild(input);
    label.appendChild(name);
    $("sourceLanguageOptions").appendChild(label);
    sourceLanguageRows.push({ label, searchText: (language.label + " " + language.code).toLowerCase() });
  }
  for (const language of TARGET_LANGUAGES) {
    const option = document.createElement("option");
    option.value = language.code;
    option.textContent = language.label;
    $("targetLanguage").appendChild(option);
    if (language.selectedByDefault) $("targetLanguage").value = language.code;
  }
  const sourceOptions = [...$("sourceLanguageOptions").querySelectorAll("input")].filter(
    (input) => input.type === "checkbox",
  );
  function filterSourceLanguages(query) {
    const normalized = query.trim().toLowerCase();
    for (const row of sourceLanguageRows) {
      row.label.hidden = normalized !== "" && !row.searchText.includes(normalized);
    }
  }
  function selectedSourceLanguages() {
    return sourceOptions.filter((option) => option.checked).map((option) => option.value);
  }
  function setSourceLanguages(codes) {
    const selected = new Set(codes.map((code) => LEGACY_SOURCE_LANGUAGE_CODES[code] || code));
    sourceOptions.forEach((option) => {
      option.checked = selected.has(option.value);
    });
  }
  function updateLanguageControls(disabled) {
    const selected = sourceOptions.filter((option) => option.checked);
    $("sourceLanguageLabel").textContent = selected.length
      ? selected.map((option) => SOURCE_LANGUAGES.find((language) => language.code === option.value).label).join(", ")
      : "Auto-detect";
    $("sourceLanguageSummary").setAttribute("aria-label", "Source languages: " + $("sourceLanguageLabel").textContent);
    $("sourceLanguageOptions").disabled = disabled;
    $("sourceLanguageSummary").setAttribute("aria-disabled", String(disabled));
    if (disabled) $("sourceLanguages").open = false;
    $("targetLanguage").disabled = disabled;
  }
  function addResult() {
    const block = document.createElement("div");
    block.className = "border-b border-[#eee] py-3";
    const originalLabel = document.createElement("div");
    originalLabel.textContent = "Original";
    const originalEl = document.createElement("div");
    originalEl.className = "text-[15px] whitespace-pre-wrap text-[#666]";
    const translatedLabel = document.createElement("div");
    translatedLabel.textContent = $("targetLanguage").selectedOptions[0].textContent;
    const translatedEl = document.createElement("div");
    translatedEl.className = "mt-1 text-xl font-bold whitespace-pre-wrap text-black";
    block.appendChild(originalLabel);
    block.appendChild(originalEl);
    block.appendChild(translatedLabel);
    block.appendChild(translatedEl);
    const follow = isNearPageBottom();
    $("result").appendChild(block);
    if (follow) scrollToPageBottom();
    return { originalEl, translatedEl };
  }
  function restorePreferences() {
    const proxy = localStorage.getItem("proxy_url");
    savedProxyUrl = proxy === null ? "" : proxy;
    if (proxy) $("proxyUrl").value = proxy;
    const languages = localStorage.getItem("source_languages");
    const legacyLanguage = localStorage.getItem("source_language");
    if (languages !== null) setSourceLanguages(languages ? languages.split(",") : []);
    else if (legacyLanguage !== null) setSourceLanguages(legacyLanguage ? [legacyLanguage] : []);
    const target = localStorage.getItem("target_language");
    if (target !== null && [...$("targetLanguage").options].some((option) => option.value === target))
      $("targetLanguage").value = target;
    const key = localStorage.getItem("gemini_api_key");
    if (key) $("apiKey").value = key;
    return { key, proxyUrl: key ? currentProxyUrl() : "" };
  }
  function bindSession(session) {
    function openSettings() {
      hideMainNotice();
      hideNotice($("keyMessage"));
      hideNotice($("proxyMessage"));
      $("mainPage").hidden = true;
      $("openSettings").hidden = true;
      $("settingsPage").hidden = false;
    }
    $("openSettings").onclick = openSettings;
    $("mainNoticeSettings").onclick = openSettings;
    $("closeSettings").onclick = () => {
      $("settingsPage").hidden = true;
      $("mainPage").hidden = false;
      $("openSettings").hidden = false;
    };
    function refreshPreconnection(force = false) {
      const proxyUrl = currentProxyUrl();
      if (proxyUrl === null) return;
      const key = $("apiKey").value.trim();
      if (!session.isActive() && key && (force || !session.isPreparedFor(key, proxyUrl)))
        session.prepareConnection(key, proxyUrl);
    }
    $("saveKey").onclick = () => {
      const key = $("apiKey").value.trim();
      if (!key) return showNotice($("keyMessage"), "Please enter an API key.", true);
      const saved = writeStorage("gemini_api_key", key);
      hideMainNotice();
      refreshPreconnection();
      showNotice(
        $("keyMessage"),
        saved ? "Saved." : "Key applied for this session, but could not be saved in this browser.",
        !saved,
      );
    };
    $("clearKey").onclick = () => {
      const cleared = removeStorage("gemini_api_key");
      $("apiKey").value = "";
      session.clearPrepared();
      if (!cleared)
        showNotice($("keyMessage"), "Key cleared for this session, but it may still be saved in this browser.", true);
      else hideNotice($("keyMessage"));
    };
    $("saveProxy").onclick = () => {
      const proxy = normalizeProxyUrl($("proxyUrl").value);
      if (proxy === null)
        return showNotice(
          $("proxyMessage"),
          "Please enter a valid proxy URL (ws://, wss://, http://, or https://).",
          true,
        );
      savedProxyUrl = proxy;
      const saved = proxy ? writeStorage("proxy_url", proxy) : removeStorage("proxy_url");
      $("proxyUrl").value = proxy;
      hideMainNotice();
      refreshPreconnection();
      showNotice(
        $("proxyMessage"),
        saved
          ? proxy
            ? "Proxy saved."
            : "Proxy cleared."
          : proxy
            ? "Proxy applied for this session, but could not be saved in this browser."
            : "Proxy cleared for this session, but browser storage could not be updated.",
        !saved,
      );
    };
    $("clearProxy").onclick = () => {
      savedProxyUrl = "";
      const cleared = removeStorage("proxy_url");
      $("proxyUrl").value = "";
      refreshPreconnection();
      if (!cleared)
        showNotice(
          $("proxyMessage"),
          "Proxy cleared for this session, but it may still be saved in this browser.",
          true,
        );
      else hideNotice($("proxyMessage"));
    };
    function languagesChanged() {
      writeStorage("source_languages", selectedSourceLanguages().join(","));
      writeStorage("target_language", $("targetLanguage").value);
      updateLanguageControls(false);
      refreshPreconnection(true);
    }
    sourceOptions.forEach((option) => {
      option.onchange = languagesChanged;
    });
    $("sourceLanguageSearch").oninput = () => filterSourceLanguages($("sourceLanguageSearch").value);
    $("sourceLanguages").ontoggle = () => {
      if (!$("sourceLanguages").open) {
        $("sourceLanguageSearch").value = "";
        filterSourceLanguages("");
      }
    };
    $("sourceLanguageSummary").onclick = (event) => {
      if (session.isActive()) event.preventDefault();
    };
    document.addEventListener("click", (event) => {
      if (!$("sourceLanguages").contains(event.target)) {
        $("sourceLanguages").open = false;
        $("sourceLanguageSearch").value = "";
        filterSourceLanguages("");
      }
    });
    $("autoDetect").onclick = () => {
      setSourceLanguages([]);
      languagesChanged();
    };
    $("targetLanguage").onchange = languagesChanged;
    $("toggleTranscription").onclick = () => (session.isActive() ? session.stop() : session.start());
    // main.js is a deferred module script, so the DOM is fully parsed here; restore
    // saved preferences immediately instead of waiting for window.onload. This runs
    // last so a storage failure cannot leave the handlers above unbound.
    let restored = null;
    try {
      restored = restorePreferences();
    } catch (err) {
      log("Could not restore saved settings: " + err.message);
    } finally {
      updateLanguageControls(false);
    }
    if (restored?.key) session.prepareConnection(restored.key, restored.proxyUrl);
  }
  return {
    bindSession,
    log,
    setStatus,
    selectedSourceLanguages,
    addResult,
    apiKey: () => $("apiKey").value.trim(),
    proxyUrl: () => currentProxyUrl(),
    targetLanguage: () => $("targetLanguage").value,
    alertMissingKey: () => showMainNotice("Please enter an API key in Settings first."),
    alertInvalidProxy: () =>
      showMainNotice("Please enter a valid proxy URL in Settings (ws://, wss://, http://, or https://)."),
    clearDebug: () => {
      debugLines.length = 0;
      $("debug").textContent = "";
    },
    setActive: (active) => {
      if (active) hideMainNotice();
      const toggle = $("toggleTranscription");
      toggle.innerHTML = active
        ? '<i class="fa-solid fa-stop h-5 w-5" aria-hidden="true"></i>'
        : '<i class="fa-solid fa-microphone h-5 w-5" aria-hidden="true"></i>';
      toggle.setAttribute("aria-label", active ? "Stop transcription" : "Start transcription");
      toggle.setAttribute("data-active", String(active));
      toggle.title = active ? "Stop transcription" : "Start transcription";
      updateLanguageControls(active);
    },
    appendTranscriptions: (result, content) => {
      const input = content?.inputTranscription?.text;
      const output = content?.outputTranscription?.text;
      const follow = isNearPageBottom();
      let updated = false;
      if (result?.originalEl && input) {
        result.originalEl.textContent += input;
        updated = true;
      }
      if (result?.translatedEl && output) {
        result.translatedEl.textContent += output;
        updated = true;
      }
      if (updated && follow) scrollToPageBottom();
    },
  };
}
