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
      target: "offscreen", type: "FETCH_AUDIO", jobId: "test",
      url: "https://media.googlevideo.com/videoplayback", ...overrides,
    }, {}, resolve)),
  };
}

test("mantém o áudio no offscreen e envia apenas o progresso", async () => {
  const app = setup(async (_, options) => {
    assert.equal(options.credentials, "omit");
    return new Response("abc", { status: 206, headers: { "Content-Range": "bytes 0-2/3" } });
  });
  assert.equal((await app.download()).ok, true);
  assert.equal(Buffer.concat(app.chunks.get("test")).toString(), "abc");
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
