const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

function setup(fetch) {
  let listener;
  const messages = [];
  const runtime = {
    getURL: name => name,
    onMessage: { addListener(fn) { listener = fn; } },
    async sendMessage(msg) { messages.push(msg); },
  };
  const context = vm.createContext({
    chrome: { runtime }, fetch, URL, AbortController, AbortSignal, setTimeout, clearTimeout, atob,
    console: { error() {} },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../background/offscreen.js"), "utf8"), context);
  return {
    send: msg => new Promise(resolve => listener({ target: "offscreen", ...msg }, {}, resolve)),
    messages,
    chunks: vm.runInContext("pendingChunks", context),
    download: (overrides = {}) => new Promise(resolve => listener({
      target: "offscreen", type: "FETCH_MEDIA", jobId: "test",
      tracks: [{ url: "https://media.googlevideo.com/videoplayback", ...overrides }],
    }, {}, resolve)),
  };
}

test("gravação exige blocos em sequência e libera o áudio ao cancelar", async () => {
  const app = setup(() => assert.fail("gravação não usa fetch"));
  const chunk = { type: "RECORD_CHUNK", jobId: "rec", index: 0, data: btoa("abc") };
  assert.equal((await app.send(chunk)).ok, true);
  assert.match((await app.send({ ...chunk, index: 2 })).error, /Sequência/);
  assert.equal((await app.send({ ...chunk, index: 1, data: btoa("def") })).ok, true);
  assert.equal(Buffer.concat(app.chunks.get("rec")[0]).toString(), "abcdef");
  await app.send({ type: "RESET_CHUNKS", jobId: "rec" });
  assert.equal(app.chunks.size, 0);
});

test("mantém o áudio no offscreen e envia apenas o progresso", async () => {
  const app = setup(async (_, options) => {
    assert.equal(options.credentials, "omit");
    return new Response("abc", { status: 206, headers: { "Content-Range": "bytes 0-2/3" } });
  });
  assert.equal((await app.download()).ok, true);
  assert.equal(Buffer.concat(app.chunks.get("test")[0]).toString(), "abc");
  assert.equal(app.messages[0].received, 3);
  assert.equal(app.messages[0].data, undefined);
});

test("informa HTTP 403 e descarta os bytes da tentativa anterior", async () => {
  const app = setup(async () => new Response(null, { status: 403 }));
  app.chunks.set("test", [Buffer.from("antigo")]);
  assert.match((await app.download()).error, /HTTP 403/);
  assert.equal(app.chunks.size, 0);
});

test("não converte um download truncado", async () => {
  const app = setup(async () => new Response("abc", {
    status: 206, headers: { "Content-Range": "bytes 0-9/10" },
  }));
  assert.match((await app.download()).error, /incompleto/);
  assert.equal(app.chunks.size, 0);
});

test("usa intervalos fechados e junta o último bloco sem repetir bytes", async () => {
  const requests = [];
  const app = setup(async (_, { headers }) => {
    requests.push(headers.Range);
    if (headers.Range === "bytes=0-8388607") {
      return new Response(new Uint8Array(1048576), {
        status: 206, headers: { "Content-Range": "bytes 0-1048575/1048579" },
      });
    }
    if (headers.Range !== "bytes=1048576-1048578") return new Response(null, { status: 403 });
    return new Response("fim", {
      status: 206, headers: { "Content-Range": "bytes 1048576-1048578/1048579" },
    });
  });
  assert.equal((await app.download()).ok, true);
  assert.equal(requests.length, 2);
  const data = Buffer.concat(app.chunks.get("test")[0]);
  assert.equal(data.length, 1048579);
  assert.equal(data.subarray(-3).toString(), "fim");
});

test("descarta a transferência se o servidor repetir um intervalo", async () => {
  const app = setup(async () => new Response("abc", {
    status: 206, headers: { "Content-Range": "bytes 0-2/6" },
  }));
  assert.match((await app.download()).error, /Intervalo/);
  assert.equal(app.chunks.size, 0);
});

test("rejeita URLs de outros servidores antes do fetch", async () => {
  const app = setup(() => assert.fail("fetch inesperado"));
  assert.match((await app.download({ url: "https://fakegooglevideo.com/" })).error, /inválido/);
});

const host = "https://media.googlevideo.com/";
const master = `#EXTM3U
#EXT-X-MEDIA:URI="${host}audio",TYPE=AUDIO,GROUP-ID="234",DEFAULT=YES
#EXT-X-STREAM-INF:CODECS="avc1.4D4015,mp4a.40.2",RESOLUTION=640x360,AUDIO="234"
${host}video`;

test("HLS junta segmentos em ordem e separa vídeo e áudio", async () => {
  const app = setup(async url => {
    const name = url.pathname.slice(1);
    if (name === "master") return new Response(master);
    if (["audio", "video"].includes(name)) {
      return new Response(`#EXTM3U\n#EXTINF:2,\n${host}${name}1\n#EXTINF:2,\n${host}${name}2\n#EXT-X-ENDLIST`);
    }
    if (name.endsWith("1")) await new Promise(resolve => setTimeout(resolve, 5));
    return new Response(name);
  });
  const res = await app.send({ type: "FETCH_HLS", url: host + "master", jobId: "h", video: true });
  assert.equal(res.trackCount, 2);
  const [v, a] = app.chunks.get("h");
  assert.equal(Buffer.concat(v).toString(), "video1video2");
  assert.equal(Buffer.concat(a).toString(), "audio1audio2");
});

test("HLS de áudio rejeita listas protegidas antes de baixar segmentos", async () => {
  const app = setup(async url => new Response(url.pathname === "/master" ? master : "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128"));
  const res = await app.send({ type: "FETCH_HLS", url: host + "master", jobId: "h", video: false });
  assert.match(res.error, /protegido/);
  assert.equal(app.chunks.size, 0);
});

async function resolveVideo(formats, fetch = async () => new Response(null, { status: 403 }), format = "mp4") {
  let listener;
  const yt = { session: { context: { client: {} } }, async getBasicInfo() {
    return { basic_info: { title: "Teste" }, streaming_data: { adaptive_formats: formats } };
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../content/content.js"), "utf8"), {
    window: { Youtubei: { Innertube: { create: async () => yt } } },
    fetch, AbortSignal,
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } },
  });
  return new Promise(resolve => listener({
    type: "RESOLVE_MEDIA", videoId: "teste", format,
  }, {}, resolve));
}

test("VISIONOS resolve áudio e vídeo sem iniciar a reprodução", async () => {
  const fetch = async () => Response.json({
    videoDetails: { videoId: "teste", title: "Música" }, playabilityStatus: { status: "OK" },
    streamingData: { hlsManifestUrl: host + "master", adaptiveFormats: [
      { url: "v", height: 720, mimeType: 'video/mp4; codecs="avc1.4D4015"' },
      { url: "a", audioChannels: 2, mimeType: "audio/mp4", contentLength: "123" },
    ] },
  });
  const mp3 = await resolveVideo([], fetch, "mp3");
  assert.equal(mp3.url, "a");
  assert.equal(mp3.hls, host + "master");
  assert.equal(mp3.contentLength, 123);
  const mp4 = await resolveVideo([], fetch);
  assert.equal(mp4.client, "VISIONOS");
  assert.deepEqual(Array.from(mp4.tracks, t => t.url), ["v", "a"]);
});

const video = { has_video: true, mime_type: 'video/mp4; codecs="avc1.640028"', height: 1080, url: "video" };
const audio = { has_audio: true, mime_type: "audio/mp4", url: "audio" };

test("seleciona vídeo até 1080p com faixa de áudio separada", async () => {
  const info = await resolveVideo([audio, video, { ...video, height: 2160, url: "4k" },
    { ...video, height: 360, has_audio: true, url: "360p" }]);
  assert.deepEqual(Array.from(info.tracks, t => t.url), ["video", "audio"]);
});

test("prefere MP4 com som já incluído na mesma resolução", async () => {
  const info = await resolveVideo([video, audio, { ...video, has_audio: true, url: "completo" }]);
  assert.deepEqual(Array.from(info.tracks, t => t.url), ["completo"]);
});

test("não entrega vídeo sem som ou faixas protegidas", async () => {
  const info = await resolveVideo([video, { ...audio, drm_families: ["drm"] }]);
  assert.equal(info.ok, false);
});
