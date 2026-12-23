/**
 * Dual-layer persistent state helper:
 * 1. Synchronous browser localStorage for instant UI reads.
 * 2. Origin-independent Electron AppData disk backup (%APPDATA%\la-obrera-pos\pos-persistent-state.json)
 *    so Cashier payment history, Waiter draft orders, audit clear markers, and QR settings survive
 *    app updates, restarts, or localhost port changes with zero data loss.
 */

export function readPersistentItem(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePersistentItem(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore browser quota errors
  }
  if (window.obreraDesktop?.storage?.setItem) {
    void window.obreraDesktop.storage.setItem(key, value).catch(() => undefined);
  }
}

export function removePersistentItem(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
  if (window.obreraDesktop?.storage?.removeItem) {
    void window.obreraDesktop.storage.removeItem(key).catch(() => undefined);
  }
}

export const STORAGE_HYDRATED_EVENT = 'obrera:storage-hydrated';

/**
 * Restores any keys saved in Electron AppData disk backup that might be missing in localStorage.
 */
export async function hydratePersistentStorageFromDesktop(): Promise<Record<string, string>> {
  if (typeof window === 'undefined' || !window.obreraDesktop?.storage?.getAll) {
    return {};
  }
  try {
    const diskMap = await window.obreraDesktop.storage.getAll();
    if (!diskMap || typeof diskMap !== 'object') return {};
    const restored: Record<string, string> = {};
    for (const [key, value] of Object.entries(diskMap)) {
      if (typeof key !== 'string' || typeof value !== 'string') continue;
      restored[key] = value;
      try {
        if (window.localStorage.getItem(key) === null) {
          window.localStorage.setItem(key, value);
        }
      } catch {
        // Ignore storage write failure
      }
    }
    try {
      window.dispatchEvent(new CustomEvent(STORAGE_HYDRATED_EVENT, { detail: restored }));
    } catch {
      // Ignore event dispatch issues
    }
    return restored;
  } catch {
    return {};
  }
}
