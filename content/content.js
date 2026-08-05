// ---------------------------------------------------
// content.js — content-script que usa youtubei.js
// resolve streams de áudio e também faz o fetch em chunks.
// Inclui fallback de qualidade, troca de cliente InnerTube e
// re-resolução de URL expirada ou bloqueada.
// ---------------------------------------------------

(function () {
  if (globalThis.__YT_MP3_CONTENT_LOADED__) return;
  globalThis.__YT_MP3_CONTENT_LOADED__ = true;
  let innertube = null;
  let innertubePromise = null;
  async function getInnertube() {
    if (innertube) return innertube;
    if (innertubePromise) return innertubePromise;
    innertubePromise = (async () => {
    const lib = window.Youtubei || window.youtubei;
    if (!lib) throw new Error("youtubei_lib_missing");
    // O YouTube envia ocasionalmente attachmentRuns decorativos com índices
    // inconsistentes. youtubei.js preserva o texto, mas registra um warning
    // ruidoso. Mantemos erros reais e ocultamos apenas warnings internos.
    // O bundle expõe a API completa em `youtubei`, enquanto `Youtubei`
    // é sobrescrito no final pelo entrypoint reduzido (Innertube/default).
    const libraryLog = window.youtubei?.Log || lib.Log;
    if (libraryLog?.setLevel && libraryLog?.Level?.ERROR !== undefined) {
      libraryLog.setLevel(libraryLog.Level.ERROR);
    }
    const InnertubeCtor = lib.Innertube || lib.default;
    if (!InnertubeCtor || typeof InnertubeCtor.create !== "function")
      throw new Error("youtubei_innertube_create_missing");
    // Em content-script, a lib bundled guarda `fetch: globalThis.fetch` sem bind,
    // o que gera "Illegal invocation" quando o HTTPClient a invoca. Passamos
    // um fetch próprio com bind explícito em globalThis, e mantemos credenciais
    // para reusar a sessão do YouTube já autenticada na aba.
    const boundFetch = (...args) => globalThis.fetch.apply(globalThis, args);
    const instance = await InnertubeCtor.create({
      retrieve_player: true,
      fetch: boundFetch,
      credentials: "include",
    });
    return instance;
    })();
    try {
      innertube = await innertubePromise;
      return innertube;
    } catch (error) {
      innertubePromise = null;
      throw error;
    }
  }

  function videoIdFromUrl(url) {
    const u = new URL(url);
    return u.searchParams.get("v");
  }
  function playlistIdFromUrl(url) {
    const u = new URL(url);
    return u.searchParams.get("list");
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    (async () => {
      try {
        switch (msg.type) {
          case "GET_INFO":
            sendResponse(await getInfo(videoIdFromUrl(location.href)));
            break;
          case "RESOLVE_AUDIO":
            sendResponse(await resolveByVid(videoIdFromUrl(location.href), msg.quality));
            break;
          case "RESOLVE_AUDIO_BY_ID":
            sendResponse(await resolveByVid(msg.videoId, msg.quality));
            break;
          case "GET_PLAYLIST":
            sendResponse(await getPlaylistMeta(playlistIdFromUrl(location.href)));
            break;
          case "GET_PLAYLIST_FULL":
            sendResponse(await getPlaylistMeta(playlistIdFromUrl(location.href)));
            break;
          case "FETCH_AUDIO":
            fetchAndStream({
              url: msg.url,
              videoId: msg.videoId,
              quality: msg.quality,
              client: msg.client,
              jobId: msg.jobId,
              // Mensagens vindas do service worker não possuem sender.tab.
              // O ID precisa viajar explicitamente no payload.
              tabId: msg.tabId,
            });
            sendResponse({ ok: true });
            break;
          default:
            sendResponse({ ok: false, error: "unknown_content_message" });
        }
      } catch (err) {
        console.error("[yt-mp3][content]", err);
        sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
      }
    })();
    return true;
  });

  async function getInfo(vid) {
    const yt = await getInnertube();
    const info = await yt.getInfo(vid);
    return {
      ok: true,
      title: info.basic_info.title,
      author: info.basic_info.author,
      thumbnail: info.basic_info.thumbnail?.[0]?.url,
      durationSec: info.basic_info.duration_seconds,
    };
  }

  // TV/WEB frequentemente retornam apenas metadados SABR, sem URL HTTP nos
  // formatos de áudio. Estes clientes entregam URLs diretas neste bundle.
  const STREAM_CLIENTS = ["ANDROID_VR", "IOS", "ANDROID"];

  async function resolveByVid(vid, quality, excludedClients = []) {
    if (!vid) return { ok: false, error: "missing_video_id" };
    const yt = await getInnertube();

    let info = null;
    let selectedClient = null;
    let lastErr = null;
    for (const client of STREAM_CLIENTS.filter((name) => !excludedClients.includes(name))) {
      try {
        info = await yt.getInfo(vid, { client });
        if (getDownloadableAudioFormats(info).length) {
          selectedClient = client;
          break;
        }
        info = null;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!info) {
      return { ok: false, error: "getInfo_failed: " + String(lastErr && lastErr.message ? lastErr.message : lastErr || "no_streaming_data") };
    }

    const candidates = getDownloadableAudioFormats(info);
    const audioOnly = candidates.filter((candidate) => !candidate.has_video);
    const pool = audioOnly.length ? audioOnly : candidates;
    let format = null;
    if (quality === "128k") {
      format = pool.find((candidate) => candidate.itag === 140) || null;
    }
    if (!format) {
      format = pool.sort((a, b) => formatBitrate(b) - formatBitrate(a))[0] || null;
    }
    if (!format) return { ok: false, error: "no_audio_format" };

    // Alguns clientes entregam URL pronta; WEB pode precisar de decipher.
    let url = format.url;
    if (!url && typeof format.decipher === "function") {
      try { url = await format.decipher(yt.session?.player); } catch (e) { return { ok: false, error: "decipher_failed: " + String(e && e.message) }; }
    }
    if (!url) return { ok: false, error: "no_stream_url" };

    return {
      ok: true,
      url,
      client: selectedClient,
      videoId: vid,
      quality,
      itag: format.itag,
      contentLength: format.content_length || 0,
      mimeType: format.mime_type,
      metadata: {
        title: info.basic_info.title,
        author: info.basic_info.author,
        album: info.basic_info.album || "",
      },
      thumbnail: info.basic_info.thumbnail?.[0]?.url,
    };
  }

  function getDownloadableAudioFormats(info) {
    const streaming = info?.streaming_data;
    if (!streaming) return [];
    return [...(streaming.adaptive_formats || []), ...(streaming.formats || [])]
      .filter((format) => format?.has_audio && !format.drm_families?.length)
      .filter((format) => format.url || format.signature_cipher || format.cipher);
  }

  function formatBitrate(format) {
    return Number(format.average_bitrate || format.bitrate || 0);
  }

  // Detecta erros de fetch que indicam URL expirada ou PoToken exigido.
  async function fetchAndStream({ url, videoId, quality, client, tabId, jobId }) {
    const MAX_RETRIES = STREAM_CLIENTS.length;
    const cpn = generateCPN();
    const rejectedClients = new Set();
    if (client) rejectedClients.add(client);
    // Anexa cpn (content playback nonce) - exigido pelo googlevideo em alguns casos.
    let streamUrl = appendParam(url, "cpn", cpn);
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        await sendOffscreen({ target: "offscreen", type: "RESET_CHUNKS", tabId, jobId });
        // Não envie cookies do youtube.com ao googlevideo. Range explicita que
        // o arquivo deve ser lido desde o primeiro byte.
        const res = await fetch(streamUrl, {
          credentials: "omit",
          headers: { Range: "bytes=0-" },
        });
        if (res.status === 403 || res.status === 410) {
          // URL expirada ou bloqueada: re-resolve e tenta de novo
          if (attempt < MAX_RETRIES - 1) {
            console.warn(`[yt-mp3][content] fetch ${res.status}, re-resolvendo URL (tentativa ${attempt + 2})`);
            const newInfo = await resolveByVid(
              videoId,
              quality || "128k",
              Array.from(rejectedClients),
            );
            if (!newInfo || !newInfo.ok) throw new Error(newInfo?.error || "re_resolve_failed");
            if (newInfo.client) rejectedClients.add(newInfo.client);
            streamUrl = appendParam(newInfo.url, "cpn", cpn);
            await sleep(500 * Math.pow(2, attempt));
            continue;
          }
          throw new Error("url_expired_or_blocked_" + res.status);
        }
        if (!res.ok || !res.body) throw new Error("fetch_failed_" + res.status);
        await pumpBody(res.body, tabId, jobId);
        await chrome.runtime.sendMessage({ type: "CHUNK", tabId, jobId, bytes: 0, end: true, ok: true });
        return;
      } catch (err) {
        if (attempt === MAX_RETRIES - 1) {
          await sendOffscreen({ target: "offscreen", type: "RESET_CHUNKS", tabId, jobId }).catch(() => {});
          chrome.runtime.sendMessage({ type: "CHUNK", tabId, jobId, bytes: 0, end: true, ok: false, error: String(err && err.message ? err.message : err) }).catch(() => {});
          return;
        }
        await sleep(500 * Math.pow(2, attempt));
      }
    }
  }

  async function pumpBody(body, tabId, jobId) {
    const reader = body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const appended = await sendOffscreen({
        target: "offscreen",
        type: "APPEND_CHUNK",
        tabId,
        jobId,
        data: Array.from(value),
      });
      if (!appended?.ok) throw new Error(appended?.error || "append_chunk_failed");
      await chrome.runtime.sendMessage({ type: "CHUNK", tabId, jobId, bytes: value.byteLength, end: false });
    }
  }

  function sendOffscreen(message) {
    return chrome.runtime.sendMessage(message);
  }

  async function getPlaylistMeta(plId) {
    if (!plId) return { ok: false, error: "missing_playlist_id" };
    const yt = await getInnertube();
    let page = await yt.getPlaylist(plId);
    const items = [];
    const seen = new Set();
    // youtubei.js entrega normalmente 100 itens por pagina.
    for (let pageNumber = 0; page && pageNumber < 100; pageNumber++) {
      const sizeBefore = items.length;
      for (const item of page.items || []) {
        const normalized = normalizePlaylistItem(item);
        if (normalized?.videoId && !seen.has(normalized.videoId)) {
          seen.add(normalized.videoId);
          items.push(normalized);
        }
      }
      if (!page.has_continuation || typeof page.getContinuation !== "function") break;
      if (items.length === sizeBefore) break;
      page = await page.getContinuation();
    }
    return { ok: true, items };
  }

  function normalizePlaylistItem(item) {
    const videoId = item?.id || item?.content_id || item?.renderer_context?.command_context?.on_tap?.payload?.videoId;
    if (!videoId) return null;
    const rows = item?.metadata?.metadata?.metadata_rows || [];
    const author = item?.author?.name || textValue(rows[0]?.metadata_parts?.[0]?.text);
    const thumbnails = item?.thumbnails || item?.content_image?.image || [];
    const badges = (item?.content_image?.overlays || []).flatMap((overlay) => overlay?.badges || []);
    const durationText = badges.map((badge) => textValue(badge?.text)).find((text) => /^\d+(?::\d+){1,2}$/.test(text));
    return {
      videoId,
      title: textValue(item?.title || item?.metadata?.title) || "Sem título",
      author: author || "",
      durationSec: Number(item?.duration?.seconds) || parseDuration(durationText),
      thumbnail: thumbnails[0]?.url || "",
    };
  }

  function textValue(value) {
    if (typeof value === "string") return value;
    return value?.text || String(value || "");
  }

  function parseDuration(value) {
    if (!value) return 0;
    return String(value).split(":").reduce((total, part) => total * 60 + Number(part), 0) || 0;
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  function generateCPN() {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let s = "";
    for (let i = 0; i < 16; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
  }
  function appendParam(url, key, value) {
    try {
      const u = new URL(url);
      if (!u.searchParams.has(key)) u.searchParams.set(key, value);
      return u.toString();
    } catch { return url + (url.includes("?") ? "&" : "?") + key + "=" + value; }
  }
})();
