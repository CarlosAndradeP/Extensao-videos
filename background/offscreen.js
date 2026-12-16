// ---------------------------------------------------
// offscreen.js — script do offscreen document
// Carrega ffmpeg.wasm e executa conversao webm/m4a -> mp3.
// ---------------------------------------------------

const FFMPEG_BASE = chrome.runtime.getURL("lib/ffmpeg");
const CORE_BASE = `${FFMPEG_BASE}/core/ffmpeg-core.js`;
const WASM_URL = `${FFMPEG_BASE}/core/ffmpeg-core.wasm`;
const WORKER_URL = `${FFMPEG_BASE}/worker.js`;

let ffmpeg = null;
let ffmpegReady = false;
let ffmpegLogs = [];
const pendingChunks = new Map(); // jobId -> Uint8Array[]
const blobUrls = new Set();
let conversionQueue = Promise.resolve();

async function loadFFmpeg() {
  if (ffmpegReady) return ffmpeg;
  const mod = await import(chrome.runtime.getURL("lib/ffmpeg/ffmpeg-esm.js"));
  const Ctor = mod.FFmpeg || (mod.default && mod.default.FFmpeg) || self.FFmpegWASM;
  if (!Ctor) throw new Error("ffmpeg_lib_missing");
  ffmpeg = new Ctor();
  ffmpeg.on("log", ({ message }) => {
    ffmpegLogs.push(message);
    if (ffmpegLogs.length > 80) ffmpegLogs.shift();
    console.log("[ffmpeg]", message);
  });
  ffmpeg.on("progress", ({ progress }) => {
    if (progress && progress > 0) {
      console.log("[ffmpeg] progress", Math.round(progress * 100) + "%");
    }
  });
  await ffmpeg.load({
    coreURL: CORE_BASE,
    wasmURL: WASM_URL,
    classWorkerURL: WORKER_URL,
  });
  ffmpegReady = true;
  console.log("[yt-mp3][offscreen] ffmpeg pronto");
  return ffmpeg;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return false;
  (async () => {
    try {
      switch (msg.type) {
        case "FETCH_AUDIO": {
          await fetchAudio(msg);
          sendResponse({ ok: true });
          break;
        }
        case "RESET_CHUNKS": {
          pendingChunks.delete(jobKey(msg));
          sendResponse({ ok: true });
          break;
        }
        case "CONVERT": {
          sendResponse(await enqueueConversion(() => convert(msg)));
          break;
        }
        case "REVOKE_URL": {
          if (msg.url && blobUrls.delete(msg.url)) URL.revokeObjectURL(msg.url);
          sendResponse({ ok: true });
          break;
        }
        case "PING": {
          sendResponse({ ok: true, ready: ffmpegReady });
          break;
        }
        default:
          sendResponse({ ok: false, error: "unknown_offscreen_message" });
      }
    } catch (err) {
      console.error("[yt-mp3][offscreen] erro:", err);
      sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
    }
  })();
  return true;
});

async function fetchAudio(msg) {
  const key = jobKey(msg);
  pendingChunks.delete(key);
  const url = new URL(msg.url);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".googlevideo.com")) {
    throw new Error("Servidor de áudio inválido");
  }
  const controller = new AbortController();
  let timer;
  const resetTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), 25000);
  };
  const chunks = [];
  let received = 0;
  let lastUpdate = 0;
  try {
    resetTimeout();
    const res = await fetch(url, {
      credentials: "omit", signal: controller.signal, headers: { Range: "bytes=0-" },
    });
    if (!res.ok || !res.body) throw new Error("HTTP " + res.status);
    const range = res.headers.get("content-range");
    if (res.status === 206 && !/^bytes 0-\d+\/\d+$/i.test(range || "")) {
      throw new Error("Intervalo de áudio inválido");
    }
    const total = Number(msg.contentLength) || Number(range?.split("/")[1]) || Number(res.headers.get("content-length"));
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      resetTimeout();
      received += value.byteLength;
      chunks.push(value);
      if (Date.now() - lastUpdate >= 300) {
        lastUpdate = Date.now();
        chrome.runtime.sendMessage({ type: "AUDIO_PROGRESS", tabId: msg.tabId, jobId: msg.jobId, received, total }).catch(() => {});
      }
    }
    if (!received || (total && received !== total)) throw new Error("Áudio incompleto (" + received + "/" + total + " bytes)");
    pendingChunks.set(key, chunks);
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Tempo de espera esgotado");
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function convert(msg) {
  const key = jobKey(msg);
  const chunks = pendingChunks.get(key) || [];
  pendingChunks.delete(key);
  if (!chunks.length) return { ok: false, error: "no_input_chunks" };

  await loadFFmpeg();
  const totalLen = chunks.reduce((a, c) => a + c.length, 0);
  if (!totalLen) return { ok: false, error: "empty_input" };
  const input = new Uint8Array(totalLen);
  let o = 0;
  for (const c of chunks) { input.set(c, o); o += c.length; }

  // extensao do input baseada em mimeType do stream
  const ext = (msg.mimeType || "").includes("webm") ? "webm" : "m4a";
  const fileId = safeFileId(msg.jobId || `${msg.tabId || "legacy"}-${Date.now()}`);
  const inputName = `in-${fileId}.${ext}`;
  const outputName = `out-${fileId}.mp3`;
  const coverName = `cover-${fileId}.jpg`;
  let stage = "write_input";

  try {
    await ffmpeg.writeFile(inputName, input);

  const meta = msg.metadata || {};
  const bitrate = msg.quality || "128k";
  // Todas as entradas precisam vir antes das opcoes de saida. O FFmpeg aplica
  // opcoes por posicao; colocar -b:a/-metadata antes de cover.jpg fazia a
  // conversao terminar sem criar out.mp3.
  const args = ["-i", inputName];

  // Capa (APIC) — fetched no SW e passada como thumbnailBytes (Uint8Array) se embedThumbnail=true
  if (msg.embedThumbnail && msg.thumbnailBytes) {
    stage = "write_cover";
    await ffmpeg.writeFile(coverName, new Uint8Array(msg.thumbnailBytes));
    args.push("-i", coverName);
  }

  args.push("-map", "0:a:0", "-c:a", "libmp3lame", "-b:a", bitrate);

  if (msg.embedThumbnail && msg.thumbnailBytes) {
    // As thumbnails do YouTube já são JPEG. Copiar o stream evita decodificar
    // uma imagem 1280x720 dentro da memória limitada do WebAssembly.
    args.push("-map", "1:v:0", "-c:v", "copy", "-disposition:v", "attached_pic",
      "-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)",
      "-id3v2_version", "3");
  }

  if (msg.embedId3) {
    args.push("-metadata", `title=${meta.title || ""}`);
    args.push("-metadata", `artist=${meta.author || ""}`);
    args.push("-metadata", `album=${meta.album || ""}`);
  }

  args.push(outputName);
  ffmpegLogs = [];
  stage = "exec";
  const exitCode = await ffmpeg.exec(args);
  if (exitCode !== 0) {
    const detail = ffmpegLogs.slice(-8).join(" | ");
    throw new Error(`ffmpeg_exit_${exitCode}${detail ? `: ${detail}` : ""}`);
  }
  stage = "read_output";
  const data = await ffmpeg.readFile(outputName);
  const blob = new Blob([data], { type: "audio/mpeg" });
  const url = URL.createObjectURL(blob);
  blobUrls.add(url);

  const name = renderName(msg.nameTemplate || "${artist} - ${title}.mp3", meta);
    return { ok: true, url, filename: name };
  } catch (error) {
    const detail = ffmpegLogs.slice(-12).join(" | ");
    const message = `${stage}: ${error?.message || error}; input=${totalLen}; cover=${msg.thumbnailBytes?.length || 0}${detail ? `; logs=${detail}` : ""}`;
    // Um trap de WebAssembly deixa a instância do core sem garantias para o
    // próximo trabalho. Force uma carga limpa na tentativa seguinte.
    if (error instanceof WebAssembly.RuntimeError) {
      try { ffmpeg?.terminate(); } catch {}
      ffmpeg = null;
      ffmpegReady = false;
    }
    throw new Error(message);
  } finally {
    try { await ffmpeg.deleteFile(inputName); } catch {}
    try { await ffmpeg.deleteFile(outputName); } catch {}
    try { await ffmpeg.deleteFile(coverName); } catch {}
  }
}

function enqueueConversion(task) {
  // O processamento de arquivos longos pode superar a janela de inatividade do SW.
  const heartbeat = setInterval(() => {
    chrome.runtime.sendMessage({ type: "CONVERSION_ACTIVE" }).catch(() => {});
  }, 20000);
  const result = conversionQueue.then(task, task).finally(() => clearInterval(heartbeat));
  conversionQueue = result.catch(() => {});
  return result;
}

function jobKey(msg) {
  return msg.jobId || `tab:${msg.tabId}`;
}

function safeFileId(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "job";
}

function renderName(tpl, meta) {
  return tpl
    .replace(/\$\{artist\}/g, meta.author || "Unknown")
    .replace(/\$\{title\}/g, meta.title || "Unknown")
    .replace(/\$\{album\}/g, meta.album || "");
}
