import { createDropbox } from './dropbox';
import { createGDrive } from './gdrive';
import { createOneDrive } from './onedrive';
import { createTeraBox } from './terabox';
import { createTestCloud } from './testcloud';
import { createWeTransfer } from './wetransfer';
import type { Provider } from './types';

export * from './types';

/** Extension-page wiring: real fetch + chrome.cookies. */
export function createProviders(): Provider[] {
  return [
    createGDrive(),
    createDropbox({
      fetch: (u, i) => fetch(u, i),
      getCookie: async name => (await chrome.cookies.get({ url: 'https://www.dropbox.com', name }))?.value,
    }),
    createWeTransfer(),
    createOneDrive(),
    createTeraBox({
      fetch: (u, i) => fetch(u, i),
      getCookie: async (url, name) => (await chrome.cookies.get({ url, name }))?.value,
    }),
    // Automated tests only; compiled out of normal builds.
    ...(import.meta.env.MODE === 'e2e' ? [createTestCloud()] : []),
  ];
}

export function findProvider(providers: Provider[], url: string): Provider | undefined {
  return providers.find(p => p.matches(url.trim()));
}

/**
 * Extension pages can't set Origin/Referer on fetch, and Dropbox's listing endpoint checks
 * them. A session rule rewrites them — only for requests made by the extension itself
 * (tabId -1), never for the user's own browsing.
 */
export async function installHeaderRules(): Promise<void> {
  const RULE_ID = 1001;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [RULE_ID],
    addRules: [{
      id: RULE_ID,
      priority: 1,
      action: {
        type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
        requestHeaders: [
          { header: 'Origin', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: 'https://www.dropbox.com' },
          { header: 'Referer', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: 'https://www.dropbox.com/' },
        ],
      },
      condition: {
        urlFilter: '||www.dropbox.com/list_shared_link_folder_entries',
        tabIds: [chrome.tabs.TAB_ID_NONE],
        resourceTypes: [chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST],
      },
    }],
  });
}
