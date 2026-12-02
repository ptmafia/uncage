import { nativeFiles } from '@uncage/react/native';
import { describe, expect, it } from 'vitest';
import { assetToRef, pickedFileName } from './attachments';
import { sanitizeId } from './links';

describe('route ids', () => {
  it('sanitizeId accepts session ids only', () => {
    expect(sanitizeId('ses_01JABC-x')).toBe('ses_01JABC-x');
    expect(sanitizeId(['ses_1', 'x'])).toBe('ses_1');
    expect(sanitizeId('../x')).toBeUndefined();
    expect(sanitizeId('')).toBeUndefined();
  });
});

describe('picked photos', () => {
  it('names files with an extension that matches the type', () => {
    expect(pickedFileName({ uri: 'file:///a/IMG_1.HEIC', fileName: 'IMG_1.HEIC', mimeType: 'image/jpeg' })).toBe('IMG_1.jpg');
    expect(pickedFileName({ uri: 'file:///a/b.png', fileName: null, mimeType: 'image/png' }, 0, 42)).toBe('photo-42.png');
    expect(pickedFileName({ uri: 'file:///a/b.webp?x=1' }, 2, 42)).toBe('photo-42-2.webp');
    expect(pickedFileName({ uri: 'content://media/external/images/123', fileName: 'x/y.jpg' }, 0, 1)).toMatch(/^x_y\./);
  });

  it('becomes the { uri, name, type } upload nativeFiles() passes to the client', async () => {
    const ref = assetToRef({ uri: 'file:///cache/IMG_1.HEIC', fileName: 'IMG_1.HEIC', mimeType: 'image/jpeg' });
    expect(ref).toEqual({ uri: 'file:///cache/IMG_1.HEIC', name: 'IMG_1.jpg', type: 'image/jpeg' });
    const files = nativeFiles();
    const up = await files.toUploadable(ref);
    expect(up).toEqual({ uri: 'file:///cache/IMG_1.HEIC', name: 'IMG_1.jpg', type: 'image/jpeg' });
    expect(files.preview?.(up)).toEqual({ uri: 'file:///cache/IMG_1.HEIC' });
  });
});

describe('app.config cleartext hosts', () => {
  it('allows plain http only for loopback, private LAN and .local hosts', async () => {
    const { isPrivateHost } = await import('../app.config');
    for (const h of ['localhost', '127.0.0.1', '10.0.0.5', '172.16.1.1', '172.31.255.1', '192.168.1.20', '169.254.1.1', 'mac.local', '[::1]', '[fd12::1]']) {
      expect(isPrivateHost(h), h).toBe(true);
    }
    for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '192.169.0.1', 'local.example.com', '[2001:db8::1]']) {
      expect(isPrivateHost(h), h).toBe(false);
    }
  });
});
