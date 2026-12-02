// Background service worker: only opens the dashboard. All downloading happens in the
// dashboard tab's worker, because MV3 service workers are shut down when idle.
export default defineBackground(() => {
  const openDashboard = (link?: string) =>
    chrome.tabs.create({
      url: chrome.runtime.getURL('/dashboard.html') + (link ? `?link=${encodeURIComponent(link)}` : ''),
    });

  chrome.action.onClicked.addListener(tab => openDashboard(tab.url));

  chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({
      id: 'get-drive',
      title: 'Download with Get-Drive',
      contexts: ['link', 'page'],
    });
  });
  chrome.contextMenus.onClicked.addListener(info => openDashboard(info.linkUrl ?? info.pageUrl));
});
