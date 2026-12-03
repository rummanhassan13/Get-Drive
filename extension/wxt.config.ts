import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import { TERABOX_DOMAINS } from './src/providers/terabox';

// Hosts the extension may talk to. Requests to these carry the user's own login cookies.
const PROVIDER_HOSTS = [
  // Google Drive
  'https://drive.google.com/*',
  'https://drive.usercontent.google.com/*',
  'https://*.googleusercontent.com/*',
  // Dropbox
  'https://www.dropbox.com/*',
  'https://*.dropboxusercontent.com/*',
  // WeTransfer (we.tl short links, the transfer API, signed download links)
  'https://we.tl/*',
  'https://wetransfer.com/*',
  'https://*.wetransfer.com/*',
  'https://*.wetransfer.net/*',
  // OneDrive personal (share links, the web viewer's token service, file API + downloads)
  'https://1drv.ms/*',
  'https://onedrive.live.com/*',
  'https://api-badgerp.svc.ms/*',
  'https://my.microsoftpersonalcontent.com/*',
  'https://*.1drv.com/*',
  // OneDrive for Business / SharePoint
  'https://*.sharepoint.com/*',
  // TeraBox and its mirror domains (share pages, API, download servers)
  ...TERABOX_DOMAINS.flatMap(d => [`https://${d}/*`, `https://*.${d}/*`]),
];

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: ({ mode }) => ({
    name: 'Get-Drive',
    description: 'Download whole shared folders (Google Drive, Dropbox, OneDrive, WeTransfer, TeraBox) with resume, full speed and the same folder structure.',
    permissions: [
      'storage',
      'unlimitedStorage',
      'power',
      'cookies',
      'declarativeNetRequestWithHostAccess',
      'contextMenus',
      'tabs',
      'notifications',
    ],
    // The e2e build may also talk to the local fake cloud used by the automated tests.
    host_permissions: mode === 'e2e' ? [...PROVIDER_HOSTS, 'http://127.0.0.1/*'] : PROVIDER_HOSTS,
    action: { default_title: 'Open Get-Drive' },
  }),
});
