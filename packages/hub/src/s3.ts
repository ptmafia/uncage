/**
 * `@uncage/hub/s3`: a BlobStore on any S3-compatible service (AWS S3, Cloudflare R2, MinIO). Requests
 * are signed with AWS Signature V4 using Web Crypto only (I7), and the bucket is addressed path-style
 * (`<endpoint>/<bucket>/<prefix><sha256>`), which every such service accepts.
 */
import { sha256Hex, type BlobStore } from './store/blob.js';

const enc = new TextEncoder();

const hex = (b: ArrayBuffer): string => {
  let out = '';
  for (const x of new Uint8Array(b)) out += x.toString(16).padStart(2, '0');
  return out;
};

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', new Uint8Array(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
}

/** RFC 3986 percent-encoding as SigV4 wants it (`encodeURIComponent` plus `!'()*`). */
const uriEncode = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export type SigV4Input = {
  method: string;
  /** Absolute URL; its path is encoded as given (S3 does not double-encode). */
  url: string;
  /** Headers to sign besides the ones added here; `host` is derived from the URL when absent. Names are case-insensitive. */
  headers?: Record<string, string>;
  /** Lowercase hex SHA-256 of the body (`UNSIGNED-PAYLOAD` is not used by this store). */
  payloadSha256: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service?: string;
  /** Signing time. */
  date: Date;
};

/**
 * Signs a request. Returns the headers to send: the given ones, `host`, `x-amz-date`,
 * `x-amz-content-sha256` and `authorization`. Exported for tests against the AWS published vectors.
 */
export async function signV4(i: SigV4Input): Promise<Record<string, string>> {
  const service = i.service ?? 's3';
  const u = new URL(i.url);
  const amzDate = i.date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(i.headers ?? {})) headers[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ');
  headers.host ??= u.host;
  headers['x-amz-date'] ??= amzDate;
  headers['x-amz-content-sha256'] ??= i.payloadSha256;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const path = u.pathname
    .split('/')
    .map((seg) => uriEncode(decodeURIComponent(seg)))
    .join('/');
  const query = [...u.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonical = [i.method.toUpperCase(), path, query, canonicalHeaders, signedHeaders, i.payloadSha256].join('\n');
  const scope = `${day}/${i.region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(enc.encode(canonical))].join('\n');
  let key = await hmac(enc.encode(`AWS4${i.secretAccessKey}`), day);
  key = await hmac(key, i.region);
  key = await hmac(key, service);
  key = await hmac(key, 'aws4_request');
  const signature = hex(await hmac(key, toSign));
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}

export type S3BlobStoreOptions = {
  /** e.g. `https://s3.eu-west-1.amazonaws.com` or `https://<account>.r2.cloudflarestorage.com`. */
  endpoint: string;
  bucket: string;
  /** `auto` for R2. */
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Key prefix; objects are stored at `<prefix><sha256>`. Default none. */
  prefix?: string;
  /**
   * Note: `has` needs `s3:ListBucket` on the bucket; without it S3 answers a missing key with 403 and `has` throws.
   * Default: global `fetch`.
   */
  fetch?: typeof fetch;
};

export function createS3BlobStore(o: S3BlobStoreOptions): BlobStore {
  const doFetch = o.fetch ?? ((input, init) => fetch(input, init));
  const base = o.endpoint.replace(/\/+$/, '');
  const urlFor = (sha: string): string => `${base}/${uriEncode(o.bucket)}/${(o.prefix ?? '').split('/').map(uriEncode).join('/')}${sha}`;
  const call = async (method: string, sha: string, body?: Uint8Array, bodySha?: string): Promise<Response> => {
    const url = urlFor(sha);
    const payload = bodySha ?? (await sha256Hex(body ?? new Uint8Array(0)));
    const headers = await signV4({
      method,
      url,
      payloadSha256: payload,
      accessKeyId: o.accessKeyId,
      secretAccessKey: o.secretAccessKey,
      region: o.region,
      date: new Date(),
    });
    // `host` is set by the platform from the URL.
    delete headers.host;
    return doFetch(url, { method, headers, body: body });
  };
  const fail = async (what: string, res: Response): Promise<never> => {
    const text = await res.text().catch(() => '');
    throw new Error(`S3 ${what} failed: ${res.status} ${text.slice(0, 200)}`);
  };
  const HEX = /^[0-9a-f]{64}$/;
  return {
    async put(bytes) {
      const sha256 = await sha256Hex(bytes);
      const res = await call('PUT', sha256, bytes, sha256);
      if (!res.ok) await fail('put', res);
      await res.body?.cancel().catch(() => undefined);
      return { sha256, bytes: bytes.byteLength };
    },
    async get(sha256) {
      if (!HEX.test(sha256)) return null;
      const res = await call('GET', sha256);
      if (res.status === 404) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!res.ok) await fail('get', res);
      return new Uint8Array(await res.arrayBuffer());
    },
    async has(sha256) {
      if (!HEX.test(sha256)) return false;
      const res = await call('HEAD', sha256);
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 404) return false;
      if (!res.ok) throw new Error(`S3 has failed: ${res.status}`);
      return true;
    },
    async delete(sha256) {
      if (!HEX.test(sha256)) return;
      const res = await call('DELETE', sha256);
      if (res.status === 404) {
        await res.body?.cancel().catch(() => undefined);
        return;
      }
      if (!res.ok) await fail('delete', res);
      await res.body?.cancel().catch(() => undefined);
    },
  };
}
