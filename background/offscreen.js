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
const pendingChunks = new Map(); // jobId -> faixas, cada uma com blocos Uint8Array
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
        case "RECORD_CHUNK": {
          const key = jobKey(msg);
          const tracks = pendingChunks.get(key) || [[]];
          if (tracks[0].length !== msg.index) throw new Error("Sequência de áudio interrompida");
          tracks[0].push(Uint8Array.from(atob(msg.data), c => c.charCodeAt(0)));
          pendingChunks.set(key, tracks);
          sendResponse({ ok: true });
          break;
        }
        case "FETCH_HLS": {
          const key = jobKey(msg);
          pendingChunks.delete(key);
          const tracks = await fetchHls(msg);
          pendingChunks.set(key, tracks);
          sendResponse({ ok: true, trackCount: tracks.length });
          break;
        }
        case "FETCH_MEDIA": {
          const key = jobKey(msg);
          pendingChunks.delete(key);
          const tracks = [];
          for (const track of msg.tracks) {
            tracks.push(await fetchTrack(msg, track, tracks.length));
          }
          pendingChunks.set(key, tracks);
          sendResponse({ ok: true });
          break;
        }
        case "SAVE_VIDEO": {
          const tracks = pendingChunks.get(jobKey(msg));
          pendingChunks.delete(jobKey(msg));
          if (!tracks?.length) throw new Error("Vídeo ausente");
          const parts = tracks.length === 1 ? tracks[0] :
            [await enqueueConversion(() => muxVideo(tracks, msg.jobId))];
          const url = URL.createObjectURL(new Blob(parts, { type: "video/mp4" }));
          blobUrls.add(url);
          sendResponse({ ok: true, url, filename: renderName(msg.nameTemplate, msg.metadata) });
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

function mediaUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".googlevideo.com")) {
    throw new Error("Servidor de mídia inválido");
  }
  return url;
}

async function hlsResource(value, playlist = false) {
  const url = mediaUrl(value);
  const response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(25000) });
  if (response.status !== 200) throw new Error("HTTP " + response.status);
  if (playlist) {
    const lines = (await response.text()).trim().split(/\r?\n/);
    if (lines[0] !== "#EXTM3U" || lines.some(line => /^#EXT-X-(?:SESSION-)?KEY:/.test(line))) {
      throw new Error("Manifesto HLS inválido ou protegido");
    }
    return lines;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw new Error("Segmento HLS vazio");
  return bytes;
}

async function fetchHls(msg) {
  const master = await hlsResource(msg.url, true);
  const audio = new Map();
  const variants = [];
  for (const [i, line] of master.entries()) {
    if (line.startsWith("#EXT-X-MEDIA:") && line.includes("TYPE=AUDIO")) {
      const id = /GROUP-ID="([^"]+)"/.exec(line)?.[1];
      const uri = /URI="([^"]+)"/.exec(line)?.[1];
      if (id && uri && (!audio.has(id) || line.includes("DEFAULT=YES"))) audio.set(id, uri);
    }
    if (!line.startsWith("#EXT-X-STREAM-INF:") || !line.includes("avc1")) continue;
    const height = Number(/RESOLUTION=\d+x(\d+)/.exec(line)?.[1]);
    const group = /AUDIO="([^"]+)"/.exec(line)?.[1];
    if (height && height <= 1080) variants.push({ height, group, url: master[i + 1], aac: line.includes("mp4a.40.2") });
  }
  const best = variants.filter(v => audio.has(v.group))
    .sort((a, b) => Number(b.aac) - Number(a.aac) || b.height - a.height)[0];
  if (!best) throw new Error("HLS sem faixas compatíveis");
  const urls = [audio.get(best.group)];
  if (msg.video) urls.unshift(best.url);
  const tracks = [];
  let received = 0;
  for (const url of urls) {
    const lines = await hlsResource(url, true);
    const segments = lines.filter(line => line && !line.startsWith("#"));
    if (!lines.includes("#EXT-X-ENDLIST") || !segments.length ||
        lines.some(line => /^#EXT-X-(MAP|BYTERANGE):/.test(line)) ||
        segments.length !== lines.filter(line => line.startsWith("#EXTINF:")).length) {
      throw new Error("Lista HLS incompleta ou incompatível");
    }
    const chunks = [];
    for (let i = 0; i < segments.length; i += 3) {
      const batch = await Promise.all(segments.slice(i, i + 3).map(segment => hlsResource(segment)));
      chunks.push(...batch);
      for (const bytes of batch) received += bytes.length;
      const fraction = (tracks.length + chunks.length / segments.length) / urls.length;
      chrome.runtime.sendMessage({ type: "MEDIA_PROGRESS", tabId: msg.tabId, jobId: msg.jobId,
        received, total: Math.ceil(received / fraction) }).catch(() => {});
    }
    tracks.push(chunks);
  }
  return tracks;
}

async function fetchTrack(msg, track, index) {
  const url = mediaUrl(track.url);
  const controller = new AbortController();
  let timer;
  const resetTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), 25000);
  };
  const chunks = [];
  // O servidor pode recusar intervalos abertos mesmo com uma URL válida.
  const blockSize = 8 * 1024 * 1024;
  let total = Number(track.contentLength) || 0;
  let received = 0;
  let lastUpdate = 0;
  const offset = index ? Number(msg.tracks[0].contentLength) || 0 : 0;
  const size = msg.tracks.reduce((sum, t) => sum + (Number(t.contentLength) || 0), 0);
  try {
    do {
      resetTimeout();
      const end = Math.min(received + blockSize, total || Infinity) - 1;
      const res = await fetch(url, {
        credentials: "omit", signal: controller.signal,
        headers: { Range: `bytes=${received}-${end}` },
      });
      if (!res.ok || !res.body) throw new Error("HTTP " + res.status);
      let expected;
      if (res.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(res.headers.get("content-range"));
        if (!range || Number(range[1]) !== received || Number(range[2]) < received ||
            Number(range[2]) > end || Number(range[2]) >= Number(range[3]) ||
            (total && total !== Number(range[3]))) {
          throw new Error("Intervalo de mídia inválido");
        }
        total = Number(range[3]);
        expected = Number(range[2]) + 1;
      } else if (res.status === 200 && !received) {
        // Alguns servidores ignoram Range e enviam o arquivo completo.
        total ||= Number(res.headers.get("content-length"));
        expected = total;
      } else {
        throw new Error("Servidor não confirmou a continuação do arquivo");
      }
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        resetTimeout();
        received += value.byteLength;
        chunks.push(value);
        if (Date.now() - lastUpdate >= 300) {
          lastUpdate = Date.now();
          chrome.runtime.sendMessage({
            type: "MEDIA_PROGRESS", tabId: msg.tabId, jobId: msg.jobId,
            received: received + offset, total: msg.tracks.length === 1 ? total : size,
          }).catch(() => {});
        }
      }
      if (expected && received !== expected) throw new Error("Bloco incompleto (" + received + "/" + expected + " bytes)");
    } while (received < total);
    if (!received || (total && received !== total)) throw new Error("Arquivo incompleto (" + received + "/" + total + " bytes)");
    return chunks;
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Tempo de espera esgotado");
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function muxVideo(tracks, jobId) {
  await loadFFmpeg();
  const id = safeFileId(jobId);
  const video = id + "-video.mp4", audio = id + "-audio.m4a", output = id + ".mp4";
  try {
    for (const name of [video, audio]) {
      const data = await new Blob(tracks.shift()).arrayBuffer();
      await ffmpeg.writeFile(name, new Uint8Array(data));
    }
    const code = await ffmpeg.exec(["-i", video, "-i", audio, "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", output]);
    if (code !== 0) throw new Error("Não foi possível juntar vídeo e áudio");
    return await ffmpeg.readFile(output);
  } finally {
    for (const name of [video, audio, output]) {
      try { await ffmpeg.deleteFile(name); } catch {}
    }
  }
}

async function convert(msg) {
  const key = jobKey(msg);
  const chunks = pendingChunks.get(key)?.[0] || [];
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
