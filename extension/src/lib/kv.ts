// Minimal IndexedDB key-value store (folder handles can't go in chrome.storage).
const open = () => new Promise<IDBDatabase>((resolve, reject) => {
  const r = indexedDB.open('get-drive-kv', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

export async function kvGet<T>(key: string): Promise<T | undefined> {
  const db = await open();
  return new Promise(resolve => {
    const r = db.transaction('kv').objectStore('kv').get(key);
    r.onsuccess = () => resolve(r.result as T | undefined);
    r.onerror = () => resolve(undefined);
  });
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction('kv', 'readwrite');
    t.objectStore('kv').put(value, key);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}
