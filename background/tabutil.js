export async function getActiveYouTubeTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const t = tabs.find((t) => /youtube\.com\/(watch|playlist)/.test(t.url || ""));
  return t || null;
}
