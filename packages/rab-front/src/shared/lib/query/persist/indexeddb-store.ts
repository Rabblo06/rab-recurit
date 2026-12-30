/**
 * Owner prompt 2026-12-26 §1: a small key-value store on IndexedDB, our own (no idb library), for the saved query cache.
 * Like Twenty's `isIndexedDbAvailable` (twenty-front ui/utilities/state/jotai/utils/isIndexedDbAvailable.ts:1-7), when
 * IndexedDB is missing or blocked (private browsing, a policy, an exception on access) there is no store and the app
 * keeps its cache in memory only.
 */
export interface KeyValueStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  keys(): Promise<string[]>;
  clear(): Promise<void>;
}

export const PERSIST_DB_NAME = 'crewflow-query-cache';
export const PERSIST_STORE_NAME = 'entries';

export function isIndexedDbAvailable(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function';
  } catch {
    return false;
  }
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

/** The store on IndexedDB, or null when IndexedDB is not available. The database opens on first use. */
export function openIndexedDbStore(dbName = PERSIST_DB_NAME): KeyValueStore | null {
  if (!isIndexedDbAvailable()) return null;
  let db: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(PERSIST_STORE_NAME)) req.result.createObjectStore(PERSIST_STORE_NAME);
      };
      req.onsuccess = () => {
        const opened = req.result;
        // Another tab deleting or upgrading the database: let go so it is not blocked; the next use opens it again.
        opened.onversionchange = () => {
          opened.close();
          db = null;
        };
        resolve(opened);
      };
      req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
      req.onblocked = () => reject(new Error('IndexedDB open blocked'));
    }).catch((error: unknown) => {
      db = null;
      throw error;
    });
    return db;
  };
  const run = async <T>(mode: IDBTransactionMode, body: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const database = await open();
    return request(body(database.transaction(PERSIST_STORE_NAME, mode).objectStore(PERSIST_STORE_NAME)));
  };
  return {
    get: (key) => run('readonly', (store) => store.get(key)),
    set: async (key, value) => { await run('readwrite', (store) => store.put(value, key)); },
    del: async (key) => { await run('readwrite', (store) => store.delete(key)); },
    keys: async () => (await run('readonly', (store) => store.getAllKeys())).map(String),
    clear: async () => { await run('readwrite', (store) => store.clear()); },
  };
}

/** An in-memory store with the same contract (unit tests). Values are copied in and out, as IndexedDB does. */
export function createMemoryStore(): KeyValueStore & { entries: Map<string, unknown> } {
  const entries = new Map<string, unknown>();
  const copy = <T,>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));
  return {
    entries,
    get: async (key) => copy(entries.get(key)),
    set: async (key, value) => { entries.set(key, copy(value)); },
    del: async (key) => { entries.delete(key); },
    keys: async () => [...entries.keys()],
    clear: async () => { entries.clear(); },
  };
}
