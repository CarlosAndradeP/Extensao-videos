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
        case "GET_INFO": {
          sendResponse(await sendToContent(msg.tabId, { type: "GET_INFO" }));
          break;
        }
        case "GET_PLAYLIST": {
          sendResponse(await sendToContent(msg.tabId, { type: "GET_PLAYLIST" }));
          break;
        }
        case "DOWNLOAD_SINGLE": {
          sendResponse(await beginSingle(msg.tabId, msg.quality));
          break;
        }
        case "DOWNLOAD_PLAYLIST": {
          sendResponse(await beginPlaylist(msg.tabId, msg.quality, msg.items, msg.indexes));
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
async function beginSingle(tabId, quality) {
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
  downloadSingle(tabId, quality, jobId).catch((err) => {
    console.error("[yt-mp3][single]", err);
    progressSingle(0, "erro: " + errorMessage(err), true, true, tabId, jobId);
  }).finally(() => {
    if (activeSingleTabs.get(tabId) === jobId) activeSingleTabs.delete(tabId);
  });
  return { ok: true, jobId };
}

async function downloadSingle(tabId, quality, jobId) {
  progressSingle(0, "resolvendo…", false, false, tabId, jobId);
  let info = await sendToContentRetry(tabId, { type: "RESOLVE_AUDIO", quality });
  // Fallback: se falhar e quality != 128k, re-tenta com 128k (formato 140 m4a, sem PoToken)
  if ((!info || !info.ok) && quality !== "128k") {
    progressSingle(5, "tentando fallback 128k…", false, false, tabId, jobId);
    info = await sendToContentRetry(tabId, { type: "RESOLVE_AUDIO", quality: "128k" });
  }
  if (!info || !info.ok) {
    progressSingle(0, "erro: " + (info && info.error), true, true, tabId, jobId);
    return;
  }
  // 2. assegura offscreen
  await ensureOffscreen();
  // 3. pede ao content-script para streamar os chunks, que chegam aqui via CHUNK
  const totalBytes = info.contentLength || 0;
  let received = 0;
  const ok = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      chrome.runtime.onMessage.removeListener(onChunk);
      clearTimeout(timeoutId);
      resolve(value);
    };
    const onChunk = (m) => {
      if (m.type !== "CHUNK" || m.tabId !== tabId || m.jobId !== jobId) return;
      received += m.bytes;
      if (totalBytes) {
        progressSingle(Math.min(90, Math.floor((received / totalBytes) * 90)), `baixando ${Math.floor(received / 1024)}KB`, false, false, tabId, jobId);
      }
      if (m.end) {
        finish(m.ok !== false);
      }
    };
    const timeoutId = setTimeout(() => finish(false), 30 * 60 * 1000);
    chrome.runtime.onMessage.addListener(onChunk);
    sendToContent(tabId, {
      type: "FETCH_AUDIO",
      tabId,
      jobId,
      url: info.url,
      videoId: info.videoId,
      quality: info.quality || quality,
      client: info.client,
    }).then((started) => {
      if (!started?.ok) {
        finish(false);
      }
    });
  });
  if (!ok) {
    progressSingle(0, "falha no download", true, true, tabId, jobId);
    return;
  }

  // 4. buscar thumbnail (capa) para embutir (se habilitado)
  const opts = await chrome.storage.sync.get(DEFAULTS);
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

  // 5. converter no offscreen
  progressSingle(95, "convertendo…", false, false, tabId, jobId);
  const mp3 = await offscreenMessage({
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
  if (!mp3 || !mp3.ok) {
    progressSingle(100, "erro na conversão: " + (mp3 && mp3.error), true, true, tabId, jobId);
    return;
  }
  // 6. download via chrome.downloads
  progressSingle(99, "salvando…", false, false, tabId, jobId);
  try {
    await downloadAndWait(mp3.url, sanitizeFilename(mp3.filename));
  } finally {
    await offscreenMessage({ type: "REVOKE_URL", url: mp3.url });
  }
  progressSingle(100, "concluído", false, true, tabId, jobId);
}

// --------------------------------------------------
// Pipeline de playlist
// --------------------------------------------------
async function beginPlaylist(tabId, quality, requestedItems, indexes) {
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
  downloadPlaylist(tabId, quality, items, indexes, jobId).catch((err) => {
    console.error("[yt-mp3][playlist]", err);
    progressPlaylist({ tabId, jobId, done: true, error: true, message: errorMessage(err) });
  }).finally(() => {
    if (activePlaylistTabs.get(tabId) === jobId) activePlaylistTabs.delete(tabId);
  });
  return { ok: true, jobId };
}

async function downloadPlaylist(tabId, quality, requestedItems, indexes, jobId) {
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
  await ensureOffscreen();
  const opts = await chrome.storage.sync.get(DEFAULTS);
  let done = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const itemJobId = `${jobId}-${i}`;
    queue[i].state = "downloading";
    await persistQueue(queue, tabId);
    report({ queue, current: it.title, overallPct: Math.round((done / items.length) * 100) });
    try {
      let info = await sendToContentRetry(tabId, { type: "RESOLVE_AUDIO_BY_ID", videoId: it.videoId, quality });
      if ((!info || !info.ok) && quality !== "128k") {
        info = await sendToContentRetry(tabId, { type: "RESOLVE_AUDIO_BY_ID", videoId: it.videoId, quality: "128k" });
      }
      if (!info || !info.ok) throw new Error(info && info.error ? info.error : "resolve_failed");
      await streamToOffscreen(tabId, info, itemJobId);
      queue[i].state = "converting";
      await persistQueue(queue, tabId);
      report({ queue, current: it.title });

      let thumbnailBytes = null;
      if (opts.embedThumbnail && info.thumbnail) {
        try {
          const r = await fetch(info.thumbnail);
          if (r.ok) {
            const ab = await r.arrayBuffer();
            thumbnailBytes = Array.from(new Uint8Array(ab));
          }
        } catch {}
      }

      const mp3 = await offscreenMessage({
        type: "CONVERT",
        tabId,
        jobId: itemJobId,
        quality,
        mimeType: info.mimeType,
        metadata: info.metadata,
        thumbnailBytes,
        embedId3: opts.embedId3,
        embedThumbnail: opts.embedThumbnail,
        nameTemplate: opts.nameTemplate,
      });
      if (!mp3 || !mp3.ok) throw new Error(mp3 && mp3.error ? mp3.error : "convert_failed");
      try {
        await downloadAndWait(mp3.url, sanitizeFilename(mp3.filename));
      } finally {
        await offscreenMessage({ type: "REVOKE_URL", url: mp3.url });
      }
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

// Helper: streama áudio (content->offscreen) mantendo continuidade
async function streamToOffscreen(tabId, info, jobId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      chrome.runtime.onMessage.removeListener(onChunk);
      clearTimeout(timeoutId);
      if (error) reject(error);
      else resolve();
    };
    const onChunk = (m) => {
      if (m.type !== "CHUNK" || m.tabId !== tabId || m.jobId !== jobId) return;
      if (m.end) {
        if (m.ok === false) finish(new Error("download_failed: " + (m.error || "")));
        else finish();
      }
    };
    const timeoutId = setTimeout(() => finish(new Error("download_timeout")), 30 * 60 * 1000);
    chrome.runtime.onMessage.addListener(onChunk);
    sendToContent(tabId, {
      type: "FETCH_AUDIO",
      tabId,
      jobId,
      url: info.url,
      videoId: info.videoId,
      quality: info.quality,
      client: info.client,
    }).then((started) => {
      if (!started?.ok) finish(new Error(started?.error || "download_start_failed"));
    }).catch((err) => finish(err));
  });
}

// --------------------------------------------------
// Retry com backoff exponencial (resolve audio)
// --------------------------------------------------
async function sendToContentRetry(tabId, message, attempts = 3) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    last = await sendToContent(tabId, message);
    if (last && last.ok) return last;
    if (i < attempts - 1) await sleep(500 * Math.pow(2, i));
  }
  return last;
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
      item.state === "downloading" || item.state === "converting"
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

function sanitizeFilename(name) {
  let cleaned = String(name || "audio.mp3").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/\s+/g, " ").trim();
  if (!/\.mp3$/i.test(cleaned)) cleaned += ".mp3";
  if (cleaned.length > 200) cleaned = cleaned.slice(0, 196).replace(/[. ]+$/g, "") + ".mp3";
  return cleaned || "audio.mp3";
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function errorMessage(err) { return String(err && err.message ? err.message : err); }
