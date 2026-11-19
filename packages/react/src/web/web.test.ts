import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createUncageStore } from '../store.js';
import { fakeClient } from '../test-fixtures.js';
import { webAdapters, webFiles, webStorage, webVisibility } from './index.js';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('web adapters', () => {
  it('webVisibility follows document.visibilityState', () => {
    const v = webVisibility();
    const cb = vi.fn();
    const stop = v.subscribe(cb);
    setHidden(true);
    expect(v.visible()).toBe(false);
    setHidden(false);
    expect(cb.mock.calls).toEqual([[false], [true]]);
    stop();
    setHidden(true);
    expect(cb).toHaveBeenCalledTimes(2);
    setHidden(false);
  });

  it('a hidden tab pauses the store streams; showing it resumes them', () => {
    const f = fakeClient();
    const store = createUncageStore(f.client, webAdapters());
    store.actions.watchSession('ses_1');
    setHidden(true);
    expect(f.subs[0]!.sub.pause).toHaveBeenCalledTimes(1);
    setHidden(false);
    expect(f.subs[0]!.sub.resume).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('webStorage uses localStorage and swallows storage errors', async () => {
    const s = webStorage();
    await s.set('k', 'v');
    expect(localStorage.getItem('k')).toBe('v');
    expect(await s.get('k')).toBe('v');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await expect(s.set('k', 'w')).resolves.toBeUndefined();
  });

  it('webFiles passes Files through and previews images with an object URL', async () => {
    const create = vi.fn(() => 'blob:x');
    const revoke = vi.fn();
    const saved = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    onTestFinished(() => void Object.assign(URL, saved));
    const files = webFiles();
    const img = new File(['x'], 'a.png', { type: 'image/png' });
    expect(await files.toUploadable(img)).toBe(img);
    const p = files.preview!(img)!;
    expect(p.uri).toBe('blob:x');
    p.revoke!();
    expect(revoke).toHaveBeenCalledWith('blob:x');
    expect(files.preview!(new File(['x'], 'a.txt', { type: 'text/plain' }))).toBeUndefined();
    await expect(files.toUploadable('nope')).rejects.toThrow(TypeError);
  });
});
