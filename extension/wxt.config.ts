import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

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
];

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: ({ mode }) => ({
    name: 'Get-Drive',
    description: 'Download whole shared folders (Google Drive, Dropbox, WeTransfer, …) with resume, full speed and the same folder structure.',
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
