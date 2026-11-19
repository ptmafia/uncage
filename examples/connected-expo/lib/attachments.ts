/**
 * Photos from expo-image-picker into the composer. `useComposer().addFiles()` (with
 * `nativeFiles()` from `@uncage/react/native`) uploads `{ uri, name, type }`; the client reads the
 * `file://` copy the picker made in the app's cache with the global fetch. expo/fetch does not read
 * `content://` URIs: copy such files to the cache first.
 */

/** The fields of an `ImagePickerAsset` used here. */
export interface PickedAsset {
  uri: string;
  fileName?: string | null;
  mimeType?: string | null;
}

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/**
 * A file name with an extension that matches the image type (the hub and runtime classify by
 * both). The picker may give no name (iOS) or an extension that no longer fits after conversion to
 * JPEG.
 */
export function pickedFileName(asset: PickedAsset, index = 0, now: number = Date.now()): string {
  const mime = asset.mimeType?.toLowerCase().split(';')[0]?.trim();
  const ext = (mime && EXT_BY_MIME[mime]) ?? asset.uri.split(/[?#]/)[0]!.split('.').pop()?.toLowerCase() ?? 'jpg';
  const fromPicker = asset.fileName?.trim().replace(/[/\\]/g, '_');
  const base = fromPicker ? fromPicker.replace(/\.[^.]*$/, '') : `photo-${now}${index > 0 ? `-${index}` : ''}`;
  return `${base || 'photo'}.${ext && /^[a-z0-9]{1,5}$/.test(ext) ? ext : 'jpg'}`;
}

/** A picked asset as the `{ uri, name, type }` reference `addFiles` takes. */
export function assetToRef(asset: PickedAsset, index = 0, now: number = Date.now()): { uri: string; name: string; type: string } {
  return { uri: asset.uri, name: pickedFileName(asset, index, now), type: asset.mimeType?.split(';')[0]?.trim() ?? '' };
}
