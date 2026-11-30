import type { RNFile } from '@uncage/client';

/** Whether the app is on screen. While hidden the store pauses every stream; on return it resumes from the cursor. */
export interface VisibilityAdapter {
  subscribe(cb: (visible: boolean) => void): () => void;
  visible(): boolean;
}

/** Async key-value storage: the store keeps the last session id and composer drafts in it. */
export interface StorageAdapter {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  /** Remove every stored key that starts with `prefix`. Used on sign-out. */
  clear?(prefix: string): Promise<void>;
}

/** A file the client can upload: a browser `File` (`Blob & { name }`) or a React Native `{ uri, name, type }`. */
export type Uploadable = (Blob & { name: string }) | RNFile;

/** Turns whatever the app's file picker returns into something `client.uploadFile` takes. */
export interface FileAdapter {
  toUploadable(ref: unknown): Promise<Uploadable>;
  /** An image preview for the composer; `revoke` frees it (e.g. an object URL) when the attachment goes. */
  preview?(file: Uploadable): { uri: string; revoke?(): void } | undefined;
}

export interface StoreAdapters {
  visibility?: VisibilityAdapter;
  storage?: StorageAdapter;
  files?: FileAdapter;
  /** Clock (ms), for ids and draft save pacing in tests. */
  now?: () => number;
}

/** Always visible (no platform signal): streams stay open. */
export const alwaysVisible: VisibilityAdapter = { subscribe: () => () => {}, visible: () => true };

/** In-memory storage (nothing survives a reload). */
export function memoryStorage(): StorageAdapter {
  const map = new Map<string, string>();
  return {
    get: async (k) => map.get(k) ?? null,
    set: async (k, v) => {
      map.set(k, v);
    },
    clear: async (prefix) => {
      for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
    },
  };
}

export const isRNFile = (v: unknown): v is RNFile =>
  typeof v === 'object' && v !== null && typeof (v as RNFile).uri === 'string' && typeof (v as RNFile).name === 'string';

export const isNamedBlob = (v: unknown): v is Blob & { name: string } =>
  typeof Blob !== 'undefined' && v instanceof Blob && typeof (v as { name?: unknown }).name === 'string';

/** Passes a named `Blob` / `File` or an `{ uri, name, type }` reference through; refuses anything else. */
export const passthroughFiles: FileAdapter = {
  async toUploadable(ref) {
    if (isNamedBlob(ref)) return ref;
    if (isRNFile(ref)) return { uri: ref.uri, name: ref.name, type: typeof ref.type === 'string' ? ref.type : '' };
    throw new TypeError('Not a file: pass a File, or { uri, name, type } in React Native.');
  },
};
