// Optional per-device memory of the unlocked account key. The stored CryptoKey is
// not extractable, and nothing is kept unless the person asks for it.
const DATABASE = 'dtsync-keys';
const STORE = 'account-keys';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = action(database.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    database.close();
  }
}

export async function loadRememberedKey(userId: string): Promise<CryptoKey | null> {
  try {
    const value = await run<unknown>('readonly', store => store.get(userId));
    return value instanceof CryptoKey ? value : null;
  } catch {
    return null;
  }
}

export async function rememberKey(userId: string, key: CryptoKey): Promise<void> {
  await run('readwrite', store => store.put(key, userId));
}

export async function forgetKeys(): Promise<void> {
  try {
    await run('readwrite', store => store.clear());
  } catch {
    // Private windows may refuse storage; there is then nothing to forget.
  }
}
