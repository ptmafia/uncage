import type { RNFile } from '@uncage/client';
import type { FileAdapter, StorageAdapter, StoreAdapters, VisibilityAdapter } from '../adapters.js';

/** The part of React Native's `AppState` used here (pass `AppState` from `react-native`). */
export interface AppStateLike {
  currentState: string | null | undefined;
  addEventListener(type: 'change', listener: (state: string) => void): { remove(): void };
}

/**
 * React Native `AppState`: `background` pauses every stream and machine polling (the stream is
 * closed); coming back resumes from the cursor. `inactive` (iOS transitions such as Control
 * Center) counts as visible so a glance does not drop the stream.
 */
export function appStateVisibility(appState: AppStateLike): VisibilityAdapter {
  const isVisible = (s: string | null | undefined) => s !== 'background';
  return {
    visible: () => isVisible(appState.currentState),
    subscribe(cb) {
      let last = isVisible(appState.currentState);
      const sub = appState.addEventListener('change', (s) => {
        const v = isVisible(s);
        if (v === last) return;
        last = v;
        cb(v);
      });
      return () => sub.remove();
    },
  };
}

/** The part of `@react-native-async-storage/async-storage` used here. */
export interface AsyncStorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  getAllKeys?(): Promise<readonly string[]>;
  removeItem?(key: string): Promise<void>;
}

export function asyncStorage(storage: AsyncStorageLike): StorageAdapter {
  const adapter: StorageAdapter = {
    get: async (k) => (await storage.getItem(k)) ?? null,
    set: (k, v) => storage.setItem(k, v),
  };
  if (storage.getAllKeys && storage.removeItem) {
    adapter.clear = async (prefix) => {
      const keys = await storage.getAllKeys!();
      await Promise.all(keys.filter((key) => key.startsWith(prefix)).map((key) => storage.removeItem!(key)));
    };
  }
  return adapter;
}

/**
 * Picked files from expo-image-picker / expo-document-picker (`{ uri, fileName | name, mimeType | type }`)
 * become `{ uri, name, type }` uploads; an image's `uri` is its preview.
 */
export function nativeFiles(): FileAdapter {
  return {
    async toUploadable(ref) {
      const r = (ref ?? {}) as { uri?: unknown; name?: unknown; fileName?: unknown; type?: unknown; mimeType?: unknown };
      if (typeof r.uri !== 'string') throw new TypeError('Not a picked file: expected { uri, name, type }.');
      const fromUri = r.uri.split(/[?#]/)[0]!.split('/').filter(Boolean).at(-1) || 'file';
      const name = typeof r.fileName === 'string' && r.fileName ? r.fileName : typeof r.name === 'string' && r.name ? r.name : fromUri;
      const type = typeof r.mimeType === 'string' ? r.mimeType : typeof r.type === 'string' && r.type.includes('/') ? r.type : '';
      const file: RNFile = { uri: r.uri, name, type };
      return file;
    },
    preview(file) {
      const f = file as RNFile;
      return typeof f.uri === 'string' && f.type.startsWith('image/') ? { uri: f.uri } : undefined;
    },
  };
}

/** The three adapters for a React Native app. */
export function nativeAdapters(o: { appState: AppStateLike; storage: AsyncStorageLike }): StoreAdapters {
  return { visibility: appStateVisibility(o.appState), storage: asyncStorage(o.storage), files: nativeFiles() };
}
