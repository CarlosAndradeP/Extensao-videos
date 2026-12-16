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
    chrome: { runtime }, fetch, URL, AbortController, setTimeout, clearTimeout,
    console: { error() {} },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../background/offscreen.js"), "utf8"), context);
  return {
    messages,
    chunks: vm.runInContext("pendingChunks", context),
    download: (overrides = {}) => new Promise(resolve => listener({
      target: "offscreen", type: "FETCH_MEDIA", jobId: "test",
      tracks: [{ url: "https://media.googlevideo.com/videoplayback", ...overrides }],
    }, {}, resolve)),
  };
}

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
    status: 206, headers: { "Content-Range": "bytes 0-2/10" },
  }));
  assert.match((await app.download()).error, /incompleto/);
  assert.equal(app.chunks.size, 0);
});

test("rejeita URLs de outros servidores antes do fetch", async () => {
  const app = setup(() => assert.fail("fetch inesperado"));
  assert.match((await app.download({ url: "https://fakegooglevideo.com/" })).error, /inválido/);
});

async function resolveVideo(formats) {
  let listener;
  const yt = { async getBasicInfo() {
    return { basic_info: { title: "Teste" }, streaming_data: { adaptive_formats: formats } };
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../content/content.js"), "utf8"), {
    window: { Youtubei: { Innertube: { create: async () => yt } } },
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } },
  });
  return new Promise(resolve => listener({
    type: "RESOLVE_MEDIA", videoId: "teste", format: "mp4",
  }, {}, resolve));
}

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
