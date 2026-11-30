import { isNamedBlob, passthroughFiles, type FileAdapter, type StorageAdapter, type StoreAdapters, type VisibilityAdapter } from '../adapters.js';

/**
 * Page visibility (`document.visibilityState`): a hidden tab pauses every stream; showing it again
 * resumes from the cursor. Without a `document` (SSR) it is always visible.
 */
export function webVisibility(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): VisibilityAdapter {
  if (!doc) return { subscribe: () => () => {}, visible: () => true };
  const visible = () => doc.visibilityState !== 'hidden';
  return {
    visible,
    subscribe(cb) {
      const on = () => cb(visible());
      doc.addEventListener('visibilitychange', on);
      return () => doc.removeEventListener('visibilitychange', on);
    },
  };
}

/** `localStorage` (or another Web `Storage`); unavailable or full storage is ignored. */
export function webStorage(storage?: Storage): StorageAdapter {
  const pick = (): Storage | undefined => {
    if (storage) return storage;
    try {
      return typeof localStorage === 'undefined' ? undefined : localStorage;
    } catch {
      return undefined; // e.g. blocked third-party storage
    }
  };
  return {
    async get(k) {
      try {
        return pick()?.getItem(k) ?? null;
      } catch {
        return null;
      }
    },
    async set(k, v) {
      try {
        pick()?.setItem(k, v);
      } catch {
        // Quota or privacy mode: the draft just isn't kept.
      }
    },
    async clear(prefix) {
      const target = pick();
      if (!target) return;
      for (let i = target.length - 1; i >= 0; i--) {
        const key = target.key(i);
        if (key?.startsWith(prefix)) target.removeItem(key);
      }
    },
  };
}

/** Browser `File`s; images get an object-URL preview, revoked when the attachment goes. */
export function webFiles(): FileAdapter {
  return {
    toUploadable: passthroughFiles.toUploadable,
    preview(file) {
      if (!isNamedBlob(file) || !file.type.startsWith('image/') || typeof URL.createObjectURL !== 'function') return undefined;
      const uri = URL.createObjectURL(file);
      return { uri, revoke: () => URL.revokeObjectURL(uri) };
    },
  };
}

/** All three web adapters. */
export function webAdapters(): StoreAdapters {
  return { visibility: webVisibility(), storage: webStorage(), files: webFiles() };
}

export { useSpeechInput } from './speech.js';
