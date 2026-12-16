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
          case "RECORD_AUDIO":
            sendResponse(await recordPlayback(msg.jobId));
            break;
          case "CANCEL_RECORDING":
            cancelRecording?.();
            sendResponse({ ok: true });
            break;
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

  let cancelRecording;

  async function recordPlayback(jobId) {
    const video = document.querySelector("video.html5-main-video");
    const videoId = videoIdFromUrl(location.href);
    const ad = () => document.querySelector("#movie_player.ad-showing");
    if (cancelRecording) throw new Error("Já existe uma gravação");
    if (!video?.captureStream || !videoId || !Number.isFinite(video.duration) || !video.duration || ad()) {
      throw new Error("Inicie o vídeo e aguarde o fim dos anúncios antes de gravar");
    }
    if (video.mediaKeys) throw new Error("Conteúdo protegido");
    const duration = video.duration;
    const metadata = {
      title: document.querySelector("ytd-watch-metadata h1")?.textContent.trim() || document.title.replace(/ - YouTube$/, ""),
      author: document.querySelector("#owner #channel-name a")?.textContent.trim() || "",
    };
    const originalRate = video.playbackRate;
    const events = new AbortController();
    const listen = (type, handler) => video.addEventListener(type, handler, { signal: events.signal });
    let stream, recorder, heartbeat;
    let writes = Promise.resolve();
    let error, index = 0, lastTime = 0, lastAdvance = Date.now();
    function stop(reason) {
      error ||= reason;
      if (recorder && recorder.state !== "inactive") recorder.stop();
    }
    try {
      video.pause();
      video.playbackRate = 1;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Não foi possível reiniciar o vídeo")), 15000);
        listen("seeked", () => { clearTimeout(timer); resolve(); });
        video.currentTime = 0;
      });
      stream = video.captureStream();
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error("Faixa de áudio indisponível");
      recorder = new MediaRecorder(new MediaStream([track]), { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 160000 });
      const stopped = new Promise(resolve => { recorder.onstop = resolve; });
      recorder.onerror = () => stop("Erro ao gravar o áudio");
      recorder.ondataavailable = ({ data }) => {
        if (!data.size || error) return;
        writes = writes.then(async () => {
          const bytes = new Uint8Array(await data.arrayBuffer());
          let binary = "";
          for (let i = 0; i < bytes.length; i += 16384) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
          }
          const result = await chrome.runtime.sendMessage({
            target: "offscreen", type: "RECORD_CHUNK", jobId, index: index++, data: btoa(binary),
          });
          if (!result?.ok) throw new Error(result?.error || "Falha ao guardar áudio");
        }).catch(err => stop(err.message));
      };
      cancelRecording = () => stop("Gravação cancelada");
      const check = () => {
        if (video.error || !video.isConnected || document.querySelector(".ytp-error-content-wrap")?.innerText.trim()) {
          stop("O player do YouTube interrompeu o vídeo. Verifique se ele toca até o fim nesta aba.");
        } else if (videoIdFromUrl(location.href) !== videoId || ad() || video.playbackRate !== 1) {
          stop("A reprodução mudou durante a gravação");
        } else if (video.currentTime > lastTime) {
          lastAdvance = Date.now();
          lastTime = video.currentTime;
        } else if (Date.now() - lastAdvance > 60000) {
          stop("Reprodução parada por mais de um minuto. Verifique o vídeo e tente novamente.");
        }
      };
      listen("timeupdate", check);
      listen("seeking", () => stop("Não avance nem retroceda durante a gravação"));
      listen("ended", () => { check(); stop(); });
      listen("error", () => stop("Falha na reprodução"));
      listen("emptied", () => {
        if (lastTime < duration - 1) stop("O YouTube interrompeu a reprodução antes do fim");
      });
      for (const type of ["pause", "waiting"]) {
        listen(type, () => { if (recorder.state === "recording") recorder.pause(); });
      }
      listen("playing", () => { if (recorder.state === "paused") recorder.resume(); });
      const update = async () => {
        check();
        const pct = Math.min(100, Math.floor(100 * lastTime / duration));
        const res = await chrome.runtime.sendMessage({ type: "RECORD_PROGRESS", jobId, pct }).catch(() => null);
        if (!res?.ok) stop("Conexão com a extensão interrompida");
      };
      recorder.start(2000);
      heartbeat = setInterval(update, 2000);
      update();
      await video.play();
      await stopped;
      await writes;
      if (error) throw new Error(error);
      if (!index || lastTime < duration - 1) throw new Error("Gravação incompleta");
      return { ok: true, mimeType: "audio/webm", metadata, thumbnail: "https://i.ytimg.com/vi/" + videoId + "/hqdefault.jpg" };
    } finally {
      clearInterval(heartbeat);
      events.abort();
      cancelRecording = null;
      stream?.getTracks().forEach(track => track.stop());
      if (videoIdFromUrl(location.href) === videoId) video.playbackRate = originalRate;
    }
  }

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

  const STREAM_CLIENTS = ["VISIONOS", "ANDROID_VR", "IOS", "ANDROID"];

  // O bundle local de youtubei.js ainda não reconhece VISIONOS. Normalize
  // apenas os campos consumidos pela seleção de faixas e pelo conversor.
  async function getVisionInfo(yt, videoId) {
    const session = yt.session.context.client;
    const client = {
      clientName: "VISIONOS", clientVersion: "1.02",
      deviceMake: "Apple", deviceModel: "RealityDevice17,1",
      osName: "visionOS", osVersion: "26.5.23O471",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
      visitorData: session.visitorData, hl: session.hl, gl: session.gl,
    };
    const response = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
      method: "POST", credentials: "include", signal: AbortSignal.timeout(15000),
      headers: {
        "Content-Type": "application/json", "X-YouTube-Client-Name": "101",
        "X-YouTube-Client-Version": client.clientVersion,
      },
      body: JSON.stringify({ videoId, context: { client } }),
    });
    if (!response.ok) throw new Error("Player HTTP " + response.status);
    const { videoDetails, streamingData, playabilityStatus } = await response.json();
    if (playabilityStatus?.status !== "OK" || videoDetails?.videoId !== videoId || videoDetails?.isLive) {
      throw new Error(playabilityStatus?.reason || "Vídeo indisponível");
    }
    const normalize = f => ({
      itag: f.itag, url: f.url, bitrate: f.bitrate, average_bitrate: f.averageBitrate,
      height: f.height, content_length: Number(f.contentLength) || 0, mime_type: f.mimeType,
      has_audio: Boolean(f.audioQuality || f.audioChannels), has_video: Boolean(f.height),
      drm_families: f.drmFamilies || f.drmTrackType && [f.drmTrackType],
    });
    return {
      basic_info: {
        title: videoDetails.title, author: videoDetails.author,
        thumbnail: videoDetails.thumbnail?.thumbnails?.slice().reverse(),
      },
      streaming_data: {
        hls_manifest_url: streamingData?.hlsManifestUrl,
        formats: (streamingData?.formats || []).map(normalize),
        adaptive_formats: (streamingData?.adaptiveFormats || []).map(normalize),
      },
    };
  }

  async function resolveByVid(vid, quality, excludedClients = [], output = "mp3") {
    if (!vid) return { ok: false, error: "missing_video_id" };
    const yt = await getInnertube();

    let info = null;
    let selectedClient = null;
    let lastErr = null;
    for (const client of STREAM_CLIENTS.filter((name) => !excludedClients.includes(name))) {
      try {
        info = client === "VISIONOS" ? await getVisionInfo(yt, vid) : await yt.getBasicInfo(vid, { client });
        if (output === "mp4") {
          const tracks = selectVideo(info.streaming_data);
          if (tracks || info.streaming_data?.hls_manifest_url) {
            return {
              ok: true, client, videoId: vid, tracks,
              hls: info.streaming_data.hls_manifest_url,
              metadata: { title: info.basic_info.title, author: info.basic_info.author },
            };
          }
          lastErr = info.playability_status?.reason || "Vídeo MP4 com som indisponível";
          info = null;
          continue;
        }
        if (getDownloadableAudioFormats(info).length || info.streaming_data?.hls_manifest_url) {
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
    return {
      ok: true,
      url: format?.url,
      hls: info.streaming_data.hls_manifest_url,
      client: selectedClient,
      videoId: vid,
      quality,
      itag: format?.itag,
      contentLength: format?.content_length || 0,
      mimeType: format?.mime_type,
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
