// Background service worker: opens/focuses the dashboard and brings it back after a restart.
// All downloading happens in the dashboard tab's worker, because MV3 service workers are shut
// down when idle.
const DASHBOARD = () => chrome.runtime.getURL('/dashboard.html');

async function openDashboard(link?: string) {
  const [existing] = await chrome.tabs.query({ url: `${DASHBOARD()}*` });
  if (existing?.id !== undefined) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId !== undefined) await chrome.windows.update(existing.windowId, { focused: true });
    if (link) await chrome.tabs.sendMessage(existing.id, { type: 'add-link', link }).catch(() => {});
    return;
  }
  await chrome.tabs.create({ url: DASHBOARD() + (link ? `?link=${encodeURIComponent(link)}` : ''), pinned: !link });
}

export default defineBackground(() => {
  chrome.action.onClicked.addListener(tab => openDashboard(tab.url?.startsWith('http') ? tab.url : undefined));

  chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({ id: 'get-drive', title: 'Download with Get-Drive', contexts: ['link', 'page'] });
  });
  chrome.contextMenus.onClicked.addListener(info => openDashboard(info.linkUrl ?? info.pageUrl));

  // Chrome restarted (crash, reboot, update) while a download was running: reopen the
  // dashboard so it can carry on. runtime.onStartup isn't reliable for unpacked extensions,
  // so instead: session storage is wiped when the browser closes, so the first service-worker
  // start of each browser session sees no marker.
  void (async () => {
    const { started } = await chrome.storage.session.get('started');
    if (started) return;
    await chrome.storage.session.set({ started: true });
    const { activeJobId } = await chrome.storage.local.get('activeJobId');
    if (activeJobId) await openDashboard();
  })();
});
