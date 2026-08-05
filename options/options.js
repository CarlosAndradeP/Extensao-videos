const DEFAULTS = {
  defaultQuality: "128k",
  nameTemplate: "${artist} - ${title}.mp3",
  embedId3: true,
  embedThumbnail: true,
  parallelism: 1,
};

const $ = (id) => document.getElementById(id);

chrome.storage.sync.get(DEFAULTS, (cfg) => {
  $("defaultQuality").value = cfg.defaultQuality;
  $("nameTemplate").value = cfg.nameTemplate;
  $("embedId3").checked = cfg.embedId3;
  $("embedThumbnail").checked = cfg.embedThumbnail;
});

$("save").addEventListener("click", () => {
  const cfg = {
    defaultQuality: $("defaultQuality").value,
    nameTemplate: $("nameTemplate").value.trim() || DEFAULTS.nameTemplate,
    embedId3: $("embedId3").checked,
    embedThumbnail: $("embedThumbnail").checked,
  };
  chrome.storage.sync.set(cfg, () => {
    $("status").textContent = "Salvo.";
    setTimeout(() => { $("status").textContent = ""; }, 1800);
  });
});
