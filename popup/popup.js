const $ = (id) => document.getElementById(id);

let currentTab = null;
let pageType = null;

function updateFormat() {
  const video = $("format").value === "mp4";
  $("audio-settings").classList.toggle("hidden", video);
  $("record-actions").classList.toggle("hidden", video);
  $("video-settings").classList.toggle("hidden", !video);
  $("btn-download").textContent = video ? "Baixar vídeo MP4" : "Baixar MP3";
  $("btn-download-playlist").textContent = video ? "Baixar selecionados em MP4" : "Baixar selecionados em MP3";
}
$("format").addEventListener("change", updateFormat);
updateFormat();

chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
  currentTab = tabs[0];
  const url = currentTab ? currentTab.url : "";
  if (/youtube\.com\/watch/.test(url)) {
    pageType = "single";
    $("page-type").textContent = "Vídeo único";
    $("page-title").textContent = currentTab.title || "";
    $("single-actions").classList.remove("hidden");
  } else if (/youtube\.com\/playlist/.test(url)) {
    pageType = "playlist";
    $("page-type").textContent = "Playlist";
    $("page-title").textContent = currentTab.title || "";
    $("playlist-section").classList.remove("hidden");
    await loadPlaylist(currentTab);
  } else {
    pageType = null;
    $("page-type").textContent = "Abra um vídeo ou playlist do YouTube";
  }

  const { defaultQuality } = await chrome.storage.sync.get({ defaultQuality: "128k" });
  $("quality").value = defaultQuality;
  await restoreStatus(currentTab);
});

// Sincroniza alteração de qualidade com storage
$("quality").addEventListener("change", (e) => {
  chrome.storage.sync.set({ defaultQuality: e.target.value });
});

// Botão: baixar vídeo único
$("btn-download").addEventListener("click", () => startSingle($("format").value));
$("btn-record").addEventListener("click", () => startSingle("record"));
$("btn-cancel-record").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "CANCEL_RECORDING", tabId: currentTab.id });
});

function singleControls(busy, recording) {
  $("btn-download").disabled = busy;
  $("btn-record").disabled = busy;
  $("btn-cancel-record").classList.toggle("hidden", !busy || !recording);
}

async function startSingle(format) {
  if (!currentTab || pageType !== "single") return;
  const quality = $("quality").value;
  singleControls(true, format === "record");
  $("single-progress").classList.remove("hidden");
  setPill("busy", "baixando");
  try {
    const result = await chrome.runtime.sendMessage({ type: "DOWNLOAD_SINGLE", tabId: currentTab.id, quality, format });
    if (!result?.ok) showSingleError(result?.error || "download_start_failed");
  } catch (err) {
    showSingleError(err?.message || String(err));
  }
}

// Playlist: carregar lista (via SW -> content-script -> youtubei.js)
async function loadPlaylist(tab) {
  const list = $("playlist-list");
  list.innerHTML = "";
  $("btn-download-playlist").disabled = true;
  const res = await chrome.runtime.sendMessage({ type: "GET_PLAYLIST", tabId: tab.id });
  if (!res || !res.ok) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = `Falha ao carregar playlist${res?.error ? `: ${res.error}` : ""}`;
    list.appendChild(li);
    return;
  }
  res.items.forEach((it, i) => {
    list.appendChild(createMediaRow(it, { checkboxIndex: i }));
  });
  $("btn-download-playlist").disabled = false;
  $("select-all").checked = true;
  window.__playlistItems = res.items;
}

$("select-all").addEventListener("change", (e) => {
  document.querySelectorAll("#playlist-list input[type=checkbox]").forEach((cb) => { cb.checked = e.target.checked; });
});
$("btn-invert").addEventListener("click", () => {
  document.querySelectorAll("#playlist-list input[type=checkbox]").forEach((cb) => { cb.checked = !cb.checked; });
});
$("btn-filter").addEventListener("click", () => {
  const min = parseInt($("dur-min").value, 10);
  const max = parseInt($("dur-max").value, 10);
  document.querySelectorAll("#playlist-list li").forEach((li, i) => {
    const dur = (window.__playlistItems[i] || {}).durationSec || 0;
    const ok = ((isNaN(min) || dur >= min) && (isNaN(max) || dur <= max));
    li.style.display = ok ? "" : "none";
  });
});

// Botão: baixar playlist (selecionados)
$("btn-download-playlist").addEventListener("click", async () => {
  const quality = $("quality").value;
  const selected = [];
  document.querySelectorAll("#playlist-list input[type=checkbox]").forEach((cb) => {
    if (cb.checked && cb.closest("li").style.display !== "none") selected.push(Number(cb.dataset.i));
  });
  if (!selected.length) return;
  $("btn-download-playlist").disabled = true;
  $("playlist-progress").classList.remove("hidden");
  setPill("busy", "fila");
  const items = selected.map((index) => window.__playlistItems[index]).filter(Boolean);
  try {
    const result = await chrome.runtime.sendMessage({ type: "DOWNLOAD_PLAYLIST", tabId: currentTab.id, quality, items, format: $("format").value });
    if (!result?.ok) showPlaylistError(result?.error || "playlist_start_failed");
  } catch (err) {
    showPlaylistError(err?.message || String(err));
  }
});

// Atualizações de progresso do SW -> UI
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.tabId != null && currentTab && msg.tabId !== currentTab.id) return;
  if (msg.type === "PROGRESS_SINGLE") {
    $("single-bar").style.width = msg.pct + "%";
    $("single-status").textContent = msg.status;
    if (msg.done) {
      setPill(msg.error ? "error" : "idle", msg.error ? "erro" : "pronto");
      if (!msg.error) $("single-status").textContent = "Salvo em Downloads.";
    }
    singleControls(!msg.done, msg.status?.startsWith("gravando"));
  } else if (msg.type === "PROGRESS_PLAYLIST") {
    if (Number.isFinite(msg.overallPct)) $("overall-bar").style.width = msg.overallPct + "%";
    if (msg.current !== undefined) $("current-item").textContent = msg.current || "";
    if (Array.isArray(msg.queue)) renderQueue(msg.queue);
    if (msg.done) {
      setPill(msg.error ? "error" : "idle", msg.error ? "erro" : "pronto");
      $("btn-download-playlist").disabled = false;
    }
  } else if (msg.type === "PAGE_TITLE") {
    // atualiza título quando content-script confirma
    $("page-title").textContent = msg.title || "";
  }
});

function renderQueue(queue) {
  const ul = $("queue-list");
  ul.innerHTML = "";
  queue.forEach((q) => {
    ul.appendChild(createMediaRow(q, { state: q.state }));
  });
}

function createMediaRow(item, { checkboxIndex = null, state = null } = {}) {
  const li = document.createElement("li");
  if (checkboxIndex !== null) {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.dataset.i = String(checkboxIndex);
    checkbox.checked = true;
    li.appendChild(checkbox);
  }

  const image = document.createElement("img");
  image.alt = "";
  const imageUrl = safeImageUrl(item?.thumbnail);
  if (imageUrl) image.src = imageUrl;
  li.appendChild(image);

  const meta = document.createElement("div");
  meta.className = "meta";
  const title = document.createElement("div");
  title.className = "t";
  title.textContent = item?.title || "Sem título";
  const detail = document.createElement("div");
  detail.className = "d";
  detail.textContent = `${item?.author || ""} · ${formatDur(item?.durationSec)}`;
  meta.append(title, detail);
  li.appendChild(meta);

  if (state !== null) {
    const badge = document.createElement("span");
    const safeState = ["queued", "downloading", "converting", "saving", "done", "error"].includes(state) ? state : "error";
    badge.className = `state ${safeState}`;
    badge.textContent = { queued: "fila", downloading: "baixando", converting: "convertendo", saving: "salvando", done: "pronto", error: "erro" }[safeState];
    if (item.error) detail.textContent = item.error;
    li.appendChild(badge);
  }
  return li;
}

function safeImageUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch {
    return "";
  }
}

async function restoreStatus(tab) {
  if (!tab?.id) return;
  try {
    const result = await chrome.runtime.sendMessage({ type: "GET_STATUS", tabId: tab.id });
    if (!result?.ok) return;
    if (pageType === "single" && result.single) {
      const state = result.single;
      $("single-progress").classList.remove("hidden");
      $("single-bar").style.width = `${Number(state.pct) || 0}%`;
      $("single-status").textContent = state.status || "";
      singleControls(!state.done, state.status?.startsWith("gravando"));
      setPill(state.error ? "error" : state.done ? "idle" : "busy", state.error ? "erro" : state.done ? "pronto" : "baixando");
    }
    if (pageType === "playlist" && result.playlist) {
      const state = result.playlist;
      $("playlist-progress").classList.remove("hidden");
      $("overall-bar").style.width = `${Number(state.pct) || 0}%`;
      $("current-item").textContent = state.status || "";
      $("btn-download-playlist").disabled = !state.done;
      setPill(state.error ? "error" : state.done ? "idle" : "busy", state.error ? "erro" : state.done ? "pronto" : "fila");
      const queueResult = await chrome.runtime.sendMessage({ type: "GET_QUEUE", tabId: tab.id });
      if (Array.isArray(queueResult?.queue)) renderQueue(queueResult.queue);
    }
  } catch {
    // O popup continua utilizável mesmo se o worker estiver reiniciando.
  }
}

function showSingleError(message) {
  $("single-progress").classList.remove("hidden");
  $("single-status").textContent = `Erro: ${message}`;
  singleControls(false);
  setPill("error", "erro");
}

function showPlaylistError(message) {
  $("playlist-progress").classList.remove("hidden");
  $("current-item").textContent = `Erro: ${message}`;
  $("btn-download-playlist").disabled = false;
  setPill("error", "erro");
}

$("open-options").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

function setPill(state, text) {
  const p = $("status-pill");
  p.className = "pill " + state;
  p.textContent = text;
}
function formatDur(s) {
  if (!s) return "--:--";
  const m = Math.floor(s / 60), ss = String(s % 60).padStart(2, "0");
  return `${m}:${ss}`;
}
