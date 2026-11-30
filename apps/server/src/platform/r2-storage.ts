/**
 * Object storage on Cloudflare R2 through its S3-compatible API (for hosting where the local disk is not persistent,
 * e.g. Cloudflare Containers). Plain `fetch` with AWS Signature Version 4 from node:crypto — no SDK dependency.
 *
 * Same contract as LocalFsStorage:
 *  - `immutable: true` is write-once: a conditional PUT (`If-None-Match: *`); an existing object fails with an error
 *    whose `code` is 'EEXIST' (callers already handle that code).
 *  - a missing object fails with `code` 'ENOENT'.
 *  - keys are relative paths; empty segments, "." and ".." are refused (no path traversal).
 * The secret key is used only to sign; it is never logged or put in an error message.
 */
import { createHash, createHmac } from 'node:crypto';
import type { ObjectStorage } from './ports.ts';

export interface R2Options {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Override for tests or a jurisdiction endpoint (e.g. https://<account>.eu.r2.cloudflarestorage.com). */
  endpoint?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => Date;
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();
/** RFC 3986 encoding as S3 expects for each path segment. */
const encodeSegment = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const fail = (code: string, message: string, status?: number) => Object.assign(new Error(message), { code, ...(status ? { status } : {}) });

/**
 * AWS Signature Version 4 "Authorization" header for one request without a query string. `headers` must include
 * host, x-amz-content-sha256 and x-amz-date (all names lower-case); every header given is signed.
 */
export function sigV4Authorization(input: {
  method: string;
  path: string;
  headers: Record<string, string>;
  payloadHash: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service: string;
  amzDate: string;
}): string {
  const names = Object.keys(input.headers)
    .map((n) => n.toLowerCase())
    .sort();
  const lower = Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const canonical = [input.method, input.path, '', ...names.map((n) => `${n}:${String(lower[n]).trim()}`), '', names.join(';'), input.payloadHash].join('\n');
  const day = input.amzDate.slice(0, 8);
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, day), input.region), input.service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
}

export class R2Storage implements ObjectStorage {
  private readonly endpoint: string;
  private readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  private readonly now: () => Date;
  private readonly opts: R2Options;

  constructor(opts: R2Options) {
    this.opts = opts;
    if (!opts.accountId || !opts.bucket || !opts.accessKeyId || !opts.secretAccessKey) throw new Error('R2 storage is not configured');
    this.endpoint = (opts.endpoint ?? `https://${opts.accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? (() => new Date());
  }

  private path(key: string): string {
    const segments = key.split('/');
    if (!key || segments.some((s) => s === '' || s === '.' || s === '..')) throw new Error('Invalid storage key');
    return `/${encodeSegment(this.opts.bucket)}/${segments.map(encodeSegment).join('/')}`;
  }

  /** Signs and sends one request (AWS SigV4, region "auto", service "s3"). */
  private async send(method: 'GET' | 'PUT', key: string, body?: Uint8Array, extra: Record<string, string> = {}): Promise<Response> {
    const path = this.path(key);
    const url = new URL(this.endpoint + path);
    const date = this.now();
    const amzDate = date
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}/, ''); // 20261130T101500Z
    const payloadHash = sha256(body ?? '');
    const headers: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = v;
    const authorization = sigV4Authorization({
      method,
      path,
      headers,
      payloadHash,
      accessKeyId: this.opts.accessKeyId,
      secretAccessKey: this.opts.secretAccessKey,
      region: 'auto',
      service: 's3',
      amzDate,
    });
    const { host: _host, ...sendHeaders } = headers;
    return this.fetchImpl(url.toString(), {
      method,
      headers: { ...sendHeaders, authorization },
      ...(body ? { body: body as unknown as NonNullable<RequestInit['body']> } : {}),
    });
  }

  async put(key: string, body: Uint8Array, opts: { contentType: string; immutable?: boolean }): Promise<void> {
    const res = await this.send('PUT', key, body, { 'content-type': opts.contentType, ...(opts.immutable ? { 'if-none-match': '*' } : {}) });
    if (res.ok) return;
    await res.body?.cancel().catch(() => undefined);
    if (opts.immutable && (res.status === 412 || res.status === 409)) throw fail('EEXIST', 'The object already exists', res.status);
    throw fail('STORAGE_ERROR', `Object storage write failed (HTTP ${res.status})`, res.status);
  }

  async get(key: string): Promise<Uint8Array> {
    const res = await this.send('GET', key);
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      throw fail('ENOENT', 'The object does not exist', 404);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw fail('STORAGE_ERROR', `Object storage read failed (HTTP ${res.status})`, res.status);
    }
    return new Uint8Array(await res.arrayBuffer());
  }
}
