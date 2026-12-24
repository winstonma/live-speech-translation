export function normalizeProxyUrl(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `wss://${trimmed}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol !== "wss:" && url.protocol !== "ws:") return null;
  if (url.username || url.password || /[?#]/.test(url.href)) return null;
  return url.href.replace(/\/+$/, "");
}
