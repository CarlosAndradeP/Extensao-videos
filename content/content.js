// ---------------------------------------------------
// content.js — content-script que usa youtubei.js
// Resolve a URL e os metadados na sessão da aba.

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
      retrieve_player: false,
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
          case "RESOLVE_MEDIA":
            sendResponse(await resolveByVid(msg.videoId || videoIdFromUrl(location.href), msg.quality, msg.excludedClients, msg.format));
            break;
          case "GET_PLAYLIST":
            sendResponse(await getPlaylistMeta(playlistIdFromUrl(location.href)));
            break;
          case "GET_PLAYLIST_FULL":
            sendResponse(await getPlaylistMeta(playlistIdFromUrl(location.href)));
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
    const info = await yt.getBasicInfo(vid);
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

  async function resolveByVid(vid, quality, excludedClients = [], output = "mp3") {
    if (!vid) return { ok: false, error: "missing_video_id" };
    const yt = await getInnertube();

    let info = null;
    let selectedClient = null;
    let lastErr = null;
    for (const client of STREAM_CLIENTS.filter((name) => !excludedClients.includes(name))) {
      try {
        info = await yt.getBasicInfo(vid, { client });
        if (output === "mp4") {
          const tracks = selectVideo(info.streaming_data);
          if (tracks) {
            return {
              ok: true, client, videoId: vid, tracks,
              metadata: { title: info.basic_info.title, author: info.basic_info.author },
            };
          }
          lastErr = info.playability_status?.reason || "Vídeo MP4 com som indisponível";
          info = null;
          continue;
        }
        if (getDownloadableAudioFormats(info).length) {
          selectedClient = client;
          break;
        }
        lastErr = info.playability_status?.reason || "Nenhum formato de áudio com URL direta disponível";
        info = null;
      } catch (err) {
        info = null;
        lastErr = err;
      }
    }
    if (!info) {
      return { ok: false, error: String(lastErr?.message || lastErr || "Nenhum outro cliente disponível") };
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

    const url = format.url;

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

  function selectVideo(streaming) {
    const formats = [...(streaming?.formats || []), ...(streaming?.adaptive_formats || [])]
      .filter(f => f?.url && !f.drm_families?.length);
    const audio = formats.filter(f => f.has_audio && !f.has_video && /^audio\/mp4/i.test(f.mime_type))
      .sort((a, b) => formatBitrate(b) - formatBitrate(a))[0];
    const video = formats.filter(f => f.has_video && (f.has_audio || audio) &&
      /^video\/mp4/i.test(f.mime_type) && /avc1/i.test(f.mime_type) && f.height <= 1080)
      .sort((a, b) => b.height - a.height || Number(!!b.has_audio) - Number(!!a.has_audio) ||
        formatBitrate(b) - formatBitrate(a))[0];
    if (!video) return null;
    return (video.has_audio ? [video] : [video, audio]).map(f => ({
      url: f.url, contentLength: Number(f.content_length) || 0,
    }));
  }

  function getDownloadableAudioFormats(info) {
    const streaming = info?.streaming_data;
    if (!streaming) return [];
    return [...(streaming.adaptive_formats || []), ...(streaming.formats || [])]
      .filter((format) => format?.has_audio && !format.drm_families?.length)
      .filter((format) => format.url);
  }

  function formatBitrate(format) {
    return Number(format.average_bitrate || format.bitrate || 0);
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

})();
