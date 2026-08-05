// ---------------------------------------------------
// offscreen-client.js — valida e cria o único offscreen doc
// (MV3) e provê um helper para postMessage dirigido.
// ---------------------------------------------------

const OFFSCREEN_URL = "background/offscreen.html";
let creatingOffscreen = null;

export async function hasOffscreen() {
  const documentUrl = chrome.runtime.getURL(OFFSCREEN_URL);
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [documentUrl],
    });
    return contexts.length > 0;
  }
  if (chrome.offscreen.hasDocument) return chrome.offscreen.hasDocument();
  const clients = await self.clients.matchAll();
  return clients.some((client) => client.url === documentUrl);
}

export async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["WORKERS", "BLOBS"],
      justification: "ffmpeg.wasm usa Web Worker e Blob para converter webm/m4a em MP3.",
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

export function offscreenMessage(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ target: "offscreen", ...payload }, (resp) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(resp);
    });
  });
}

