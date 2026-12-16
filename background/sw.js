import { ensureOffscreen, offscreenMessage } from './offscreen-client.js';

const DEFAULTS = {
  defaultQuality: "128k",
  nameTemplate: "${artist} - ${title}.mp3",
  embedId3: true,
  embedThumbnail: true,
  parallelism: 1,
};

const activeSingleTabs = new Map();
const activePlaylistTabs = new Map();
const lastStateWrite = new Map();
const stateWriteChains = new Map();
const recoveryReady = recoverInterruptedStates();

chrome.runtime.onInstalled.addListener(async () => {
  const saved = await chrome.storage.sync.get(null);
  const missing = Object.fromEntries(
    Object.entries(DEFAULTS).filter(([key]) => saved[key] === undefined),
  );
  if (Object.keys(missing).length) await chrome.storage.sync.set(missing);
  console.log("[yt-mp3] instalado/atualizado");
});

// --------------------------------------------------
// Roteamento de mensagens
// --------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // O documento offscreen responde a estas mensagens. Não mantenha um segundo
  // canal de resposta aberto no service worker.
  if (msg && msg.target === "offscreen") return false;
  (async () => {
    try {
      switch (msg.type) {
        case "CONVERSION_ACTIVE":
          sendResponse({ ok: true });
          break;
        case "RECORD_PROGRESS": {
          const tabId = sender.tab?.id;
          const active = activeSingleTabs.get(tabId) === msg.jobId;
          if (active) progressSingle(Math.floor(msg.pct * 0.9), "gravando áudio " + msg.pct + "%", false, false, tabId, msg.jobId);
          sendResponse({ ok: active });
          break;
        }
        case "CANCEL_RECORDING":
          sendResponse(await sendToContent(msg.tabId, { type: "CANCEL_RECORDING" }));
          break;
        case "MEDIA_PROGRESS": {
          if (activeSingleTabs.get(msg.tabId) === msg.jobId) {
            const pct = msg.total ? Math.min(90, Math.floor(90 * msg.received / msg.total)) : 0;
            progressSingle(pct, "baixando " + Math.floor(msg.received / 1024) + " KB", false, false, msg.tabId, msg.jobId);
          }
          sendResponse({ ok: true });
          break;
        }
        case "GET_INFO": {
          sendResponse(await sendToContent(msg.tabId, { type: "GET_INFO" }));
          break;
        }
        case "GET_PLAYLIST": {
          sendResponse(await sendToContent(msg.tabId, { type: "GET_PLAYLIST" }));
          break;
        }
        case "DOWNLOAD_SINGLE": {
          sendResponse(await beginSingle(msg.tabId, msg.quality, msg.format));
          break;
        }
        case "DOWNLOAD_PLAYLIST": {
          sendResponse(await beginPlaylist(msg.tabId, msg.quality, msg.items, msg.indexes, msg.format));
          break;
        }
        case "GET_QUEUE": {
          const key = queueStateKey(msg.tabId);
          const saved = await chrome.storage.session.get(key);
          sendResponse({ ok: true, queue: saved[key] || [] });
          break;
        }
        case "GET_STATUS": {
          await recoveryReady;
          const keys = [singleStateKey(msg.tabId), playlistStateKey(msg.tabId)];
          const saved = await chrome.storage.session.get(keys);
          sendResponse({
            ok: true,
            single: saved[keys[0]] || null,
            playlist: saved[keys[1]] || null,
          });
          break;
        }
        default:
          sendResponse({ ok: false, error: "unknown_message" });
      }
    } catch (err) {
      console.error("[yt-mp3][sw] erro:", err);
      sendResponse({ ok: false, error: String(err) });
    }
  })();
  return true; // async
});

// --------------------------------------------------
// Pipeline de vídeo único
// --------------------------------------------------
async function beginSingle(tabId, quality, format) {
  await recoveryReady;
  if (!Number.isInteger(tabId)) return { ok: false, error: "invalid_tab_id" };
  const activeJobId = activeSingleTabs.get(tabId);
  if (activeJobId) return { ok: false, error: "download_already_running", jobId: activeJobId };
  const jobId = createJobId("single", tabId);
  activeSingleTabs.set(tabId, jobId);
  await saveJobState(singleStateKey(tabId), {
    jobId, tabId, type: "single", state: "running", pct: 0,
    status: "resolvendo...", error: false, done: false, updatedAt: Date.now(),
  });
  downloadSingle(tabId, quality, jobId, format).catch((err) => {
    console.error("[yt-mp3][single]", err);
    progressSingle(0, "erro: " + errorMessage(err), true, true, tabId, jobId);
  }).finally(() => {
    if (activeSingleTabs.get(tabId) === jobId) activeSingleTabs.delete(tabId);
  });
  return { ok: true, jobId };
}

async function downloadSingle(tabId, quality, jobId, format) {
  progressSingle(0, "resolvendo…", false, false, tabId, jobId);
  const opts = await chrome.storage.sync.get(DEFAULTS);
  await saveMedia(tabId, quality, jobId, format, opts, undefined, async (status) => {
    progressSingle(95, status, false, false, tabId, jobId);
  });
  progressSingle(100, "concluído", false, true, tabId, jobId);
}

async function saveMedia(tabId, quality, jobId, format, opts, videoId, report) {
  const video = format === "mp4";
  try {
    let info;
    if (format === "record") {
      await ensureOffscreen();
      info = await sendToContent(tabId, { type: "RECORD_AUDIO", jobId });
      if (!info?.ok) throw new Error(info?.error || "Gravação interrompida");
    } else {
      info = await streamToOffscreen(tabId, quality, jobId, videoId, format);
    }
    await report(video ? (info.trackCount === 2 ? "juntando vídeo e áudio…" : "salvando vídeo…") : "convertendo…");
    const file = video ? await offscreenMessage({
      type: "SAVE_VIDEO", jobId, metadata: info.metadata, nameTemplate: opts.nameTemplate,
    }) : await makeMp3(tabId, jobId, quality, info, opts);
    if (!file?.ok) throw new Error(file?.error || "Falha ao preparar arquivo");
    try {
      await downloadAndWait(file.url, sanitizeFilename(file.filename, video ? "mp4" : "mp3"));
    } finally {
      await offscreenMessage({ type: "REVOKE_URL", url: file.url });
    }
  } catch (error) {
    await offscreenMessage({ type: "RESET_CHUNKS", jobId });
    throw error;
  }
}

async function makeMp3(tabId, jobId, quality, info, opts) {
  let thumbnailBytes = null;
  if (opts.embedThumbnail && info.thumbnail) {
    try {
      const r = await fetch(info.thumbnail);
      if (r.ok) {
        const ab = await r.arrayBuffer();
        thumbnailBytes = Array.from(new Uint8Array(ab)); // serializável via chrome.runtime
      }
    } catch (e) { /* sem capa, sem problema */ }
  }

  return offscreenMessage({
    type: "CONVERT",
    tabId,
    jobId,
    quality,
    mimeType: info.mimeType,
    metadata: info.metadata,
    thumbnailBytes,
    embedId3: opts.embedId3,
    embedThumbnail: opts.embedThumbnail,
    nameTemplate: opts.nameTemplate,
  });
}

// --------------------------------------------------
// Pipeline de playlist
// --------------------------------------------------
async function beginPlaylist(tabId, quality, requestedItems, indexes, format) {
  await recoveryReady;
  if (!Number.isInteger(tabId)) return { ok: false, error: "invalid_tab_id" };
  const activeJobId = activePlaylistTabs.get(tabId);
  if (activeJobId) return { ok: false, error: "playlist_already_running", jobId: activeJobId };
  const items = Array.isArray(requestedItems)
    ? requestedItems.filter((item) => item && typeof item.videoId === "string")
    : null;
  if (items && !items.length) return { ok: false, error: "empty_playlist_selection" };
  const jobId = createJobId("playlist", tabId);
  activePlaylistTabs.set(tabId, jobId);
  await saveJobState(playlistStateKey(tabId), {
    jobId, tabId, type: "playlist", state: "running", pct: 0,
    status: "preparando fila...", error: false, done: false, updatedAt: Date.now(),
  });
  downloadPlaylist(tabId, quality, items, indexes, jobId, format).catch((err) => {
    console.error("[yt-mp3][playlist]", err);
    progressPlaylist({ tabId, jobId, done: true, error: true, message: errorMessage(err) });
  }).finally(() => {
    if (activePlaylistTabs.get(tabId) === jobId) activePlaylistTabs.delete(tabId);
  });
  return { ok: true, jobId };
}

async function downloadPlaylist(tabId, quality, requestedItems, indexes, jobId, format) {
  const report = (payload) => progressPlaylist({ tabId, jobId, ...payload });
  let items = requestedItems;
  if (!items) {
    const res = await sendToContent(tabId, { type: "GET_PLAYLIST_FULL" });
    if (!res || !res.ok) {
      report({ done: true, error: true, message: res?.error || "playlist_load_failed" });
      return;
    }
    items = (indexes || []).map((i) => res.items[i]).filter(Boolean);
  }
  const queue = items.map((it) => ({ ...it, state: "queued" }));
  await persistQueue(queue, tabId);
  report({ queue, overallPct: 0, current: "" });
  const opts = await chrome.storage.sync.get(DEFAULTS);
  let done = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const itemJobId = `${jobId}-${i}`;
    queue[i].state = "downloading";
    await persistQueue(queue, tabId);
    report({ queue, current: it.title, overallPct: Math.round((done / items.length) * 100) });
    try {
      await saveMedia(tabId, quality, itemJobId, format, opts, it.videoId, async () => {
        queue[i].state = format === "mp4" ? "saving" : "converting";
        await persistQueue(queue, tabId);
        report({ queue, current: it.title });
      });
      queue[i].state = "done";
    } catch (err) {
      console.error("[yt-mp3][playlist]", it.videoId, err);
      queue[i].state = "error";
      queue[i].error = String(err && err.message ? err.message : err);
    }
    done++;
    await persistQueue(queue, tabId);
    report({ queue, current: it.title, overallPct: Math.round((done / items.length) * 100) });
  }
  const hasErrors = queue.some((item) => item.state === "error");
  report({ done: true, error: hasErrors, queue, overallPct: 100 });
}

// A aba resolve o vídeo. O documento da extensão tem permissão para ler
// googlevideo e mantém os bytes no mesmo contexto que fará a conversão.
async function streamToOffscreen(tabId, quality, jobId, videoId, format) {
  await ensureOffscreen();
  const excludedClients = [];
  const errors = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const info = await sendToContent(tabId, {
      type: "RESOLVE_MEDIA", format,
      videoId, quality, excludedClients,
    });
    if (!info?.ok) {
      errors.push(info?.error || "Não foi possível localizar o áudio");
      if (excludedClients.length) break;
    } else {
      videoId = info.videoId;
      excludedClients.push(info.client);
      if (info.tracks || info.url) {
        const result = await offscreenMessage({
          type: "FETCH_MEDIA", tabId, jobId, tracks: info.tracks || [{ url: info.url, contentLength: info.contentLength }],
        });
        if (result?.ok) return { ...info, trackCount: info.tracks?.length || 1 };
        errors.push(info.client + " " + (result?.error || "transferência interrompida"));
      }
      if (info.hls) {
        const result = await offscreenMessage({ type: "FETCH_HLS", tabId, jobId, url: info.hls, video: format === "mp4" });
        if (result?.ok) return { ...info, trackCount: result.trackCount, mimeType: "audio/aac" };
        errors.push("HLS " + (result?.error || "transferência interrompida"));
      }
    }
    if (attempt < 2) await sleep(500 * 2 ** attempt);
  }
  if (errors.some(error => error.includes("HTTP 403"))) {
    const hint = format === "mp4" ? "" : " Para salvar o áudio, abra o vídeo e use Gravar reprodução.";
    throw new Error("O YouTube recusou o download direto (HTTP 403)." + hint);
  }
  throw new Error([...new Set(errors)].join(" / "));
}

// --------------------------------------------------
// Comm com content-script
// Garante que o content-script esteja injetado antes de enviar.
// Se faltar (ex.: aba carregada antes da extensão), injeta via
// chrome.scripting e tenta de novo.
// --------------------------------------------------
function sendToContent(tabId, message) {
  return new Promise((resolve) => {
    const attempt = (retriesLeft) => {
      try {
        chrome.tabs.sendMessage(tabId, message, async (resp) => {
          const err = chrome.runtime.lastError;
          if (!err) { resolve(resp); return; }
          // "Receiving end does not exist" -> injeta content-script e re-tenta
          if (err.message && /Receiving end does not exist/i.test(err.message) && retriesLeft > 0) {
            try {
              await chrome.scripting.executeScript({
                target: { tabId },
                files: ["lib/youtubei.min.js", "content/content.js"],
              });
            } catch (e) {
              resolve({ ok: false, error: "inject_failed: " + String(e && e.message ? e.message : e) });
              return;
            }
            setTimeout(() => attempt(retriesLeft - 1), 150);
            return;
          }
          resolve({ ok: false, error: err.message });
        });
      } catch (e) { resolve({ ok: false, error: String(e) }); }
    };
    attempt(1);
  });
}

// --------------------------------------------------
// Fila em storage.session (sobrevive a restarts do SW)
// --------------------------------------------------
async function persistQueue(queue, tabId) {
  await chrome.storage.session.set({ [queueStateKey(tabId)]: queue });
}

// --------------------------------------------------
// UI helpers (projetam mensagens para o popup)
// --------------------------------------------------
function progressSingle(pct, status, error = false, done = false, tabId = null, jobId = null) {
  const payload = { type: "PROGRESS_SINGLE", tabId, jobId, pct, status, error, done };
  chrome.runtime.sendMessage(payload).catch(() => {});
  if (Number.isInteger(tabId) && jobId) {
    persistJobProgress(singleStateKey(tabId), {
      jobId, tabId, type: "single", state: done ? (error ? "error" : "done") : "running",
      pct, status, error, done, updatedAt: Date.now(),
    }, done);
  }
}
function progressPlaylist(p) {
  chrome.runtime.sendMessage({ type: "PROGRESS_PLAYLIST", ...p }).catch(() => {});
  if (Number.isInteger(p.tabId) && p.jobId) {
    const state = { ...p };
    delete state.queue;
    persistJobProgress(playlistStateKey(p.tabId), {
      ...state,
      type: "playlist",
      state: p.done ? (p.error ? "error" : "done") : "running",
      pct: p.overallPct,
      status: p.message || p.current || (p.done ? (p.error ? "concluído com erros" : "concluído") : "processando playlist"),
      updatedAt: Date.now(),
    }, Boolean(p.done));
  }
}

// --------------------------------------------------
// Helpers
// --------------------------------------------------
async function recoverInterruptedStates() {
  const saved = await chrome.storage.session.get(null);
  const patch = {};
  for (const [key, value] of Object.entries(saved)) {
    if ((key.startsWith("__single:") || key.startsWith("__playlist:")) && value && value.done === false) {
      patch[key] = {
        ...value,
        state: "error",
        status: "interrompido pelo reinício do service worker; tente novamente",
        error: true,
        done: true,
        updatedAt: Date.now(),
      };
      if (value.jobId) offscreenMessage({ type: "RESET_CHUNKS", tabId: value.tabId, jobId: value.jobId }).catch(() => {});
    }
  }
  for (const [key, value] of Object.entries(saved)) {
    if (!key.startsWith("__queue:") || !Array.isArray(value)) continue;
    const queue = value.map((item) => (
      item.state === "downloading" || item.state === "converting" || item.state === "saving"
        ? { ...item, state: "error", error: "service_worker_restarted" }
        : item
    ));
    if (queue.some((item, index) => item !== value[index])) patch[key] = queue;
  }
  if (Object.keys(patch).length) await chrome.storage.session.set(patch);
}

function persistJobProgress(key, state, force = false) {
  const now = Date.now();
  if (!force && now - (lastStateWrite.get(key) || 0) < 750) return;
  lastStateWrite.set(key, now);
  saveJobState(key, state).catch((err) => console.warn("[yt-mp3][state]", err));
}

function saveJobState(key, state) {
  const previous = stateWriteChains.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => chrome.storage.session.set({ [key]: state }));
  stateWriteChains.set(key, next);
  return next.finally(() => {
    if (stateWriteChains.get(key) === next) stateWriteChains.delete(key);
  });
}

function singleStateKey(tabId) { return `__single:${tabId}`; }
function playlistStateKey(tabId) { return `__playlist:${tabId}`; }
function queueStateKey(tabId) { return `__queue:${tabId}`; }
function createJobId(type, tabId) {
  const random = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${type}-${tabId}-${random}`;
}

async function downloadAndWait(url, filename) {
  const downloadId = await chrome.downloads.download({
    url,
    filename,
    saveAs: false,
    conflictAction: "uniquify",
  });
  if (!Number.isInteger(downloadId)) throw new Error("download_not_started");
  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      chrome.downloads.onChanged.removeListener(onChanged);
      if (error) reject(error);
      else resolve();
    };
    const onChanged = (delta) => {
      if (delta.id !== downloadId) return;
      if (delta.error?.current) finish(new Error(`download_interrupted: ${delta.error.current}`));
      else if (delta.state?.current === "interrupted") finish(new Error("download_interrupted"));
      else if (delta.state?.current === "complete") finish();
    };
    const timeoutId = setTimeout(() => finish(new Error("download_save_timeout")), 10 * 60 * 1000);
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.search({ id: downloadId }).then(([item]) => {
      if (!item) finish(new Error("download_missing"));
      else if (item.error || item.state === "interrupted") finish(new Error(`download_interrupted: ${item.error || "unknown"}`));
      else if (item.state === "complete") finish();
    }).catch(finish);
  });
  return downloadId;
}

function sanitizeFilename(name, extension) {
  let cleaned = String(name || "audio.mp3").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/\s+/g, " ").trim();
  const base = cleaned.replace(/\.mp[34]$/i, "").slice(0, 196).replace(/[. ]+$/g, "");
  return (base || "download") + "." + extension;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function errorMessage(err) { return String(err && err.message ? err.message : err); }
