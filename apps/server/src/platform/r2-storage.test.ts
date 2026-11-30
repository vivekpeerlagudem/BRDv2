import { describe, expect, it } from 'vitest';
import { R2Storage, sigV4Authorization } from './r2-storage.ts';

const SECRET = 'test-secret-not-real-0123456789abcdef';

describe('AWS Signature Version 4', () => {
  it('matches the AWS documentation example (GET Object with a Range header)', () => {
    // Example from the Amazon S3 API reference, "Signature Calculations for the Authorization Header", GET Object.
    const auth = sigV4Authorization({
      method: 'GET',
      path: '/test.txt',
      headers: {
        host: 'examplebucket.s3.amazonaws.com',
        range: 'bytes=0-9',
        'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        'x-amz-date': '20130524T000000Z',
      },
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      service: 's3',
      amzDate: '20130524T000000Z',
    });
    expect(auth).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });
});

describe('R2Storage', () => {
  const make = (handler: (url: string, init: RequestInit) => Response) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const storage = new R2Storage({
      accountId: 'acc123',
      bucket: 'crm-files',
      accessKeyId: 'AKIDTEST',
      secretAccessKey: SECRET,
      now: () => new Date('2026-11-30T10:15:00.000Z'),
      fetch: async (url, init) => {
        calls.push({ url, init });
        return handler(url, init);
      },
    });
    return { storage, calls };
  };

  it('PUTs to the account endpoint, path-style, signed, with the content type; write-once uses If-None-Match', async () => {
    const { storage, calls } = make(() => new Response(null, { status: 200 }));
    await storage.put('proposals/p 1/v1.pdf', new TextEncoder().encode('%PDF'), { contentType: 'application/pdf', immutable: true });
    const c = calls[0] as { url: string; init: RequestInit };
    expect(c.url).toBe('https://acc123.r2.cloudflarestorage.com/crm-files/proposals/p%201/v1.pdf');
    expect(c.init.method).toBe('PUT');
    const h = c.init.headers as Record<string, string>;
    expect(h['content-type']).toBe('application/pdf');
    expect(h['if-none-match']).toBe('*');
    expect(h['x-amz-date']).toBe('20261130T101500Z');
    expect(h.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/20261130\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;if-none-match;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(JSON.stringify(c)).not.toContain(SECRET);
    await storage.put('a/b.json', new Uint8Array([1]), { contentType: 'application/json' });
    const second = calls[1] as { init: RequestInit };
    expect((second.init.headers as Record<string, string>)['if-none-match']).toBeUndefined();
  });

  it('a write-once object that exists fails with code EEXIST (as the local disk driver does)', async () => {
    const { storage } = make(() => new Response('<Error/>', { status: 412 }));
    await expect(storage.put('k/x', new Uint8Array([1]), { contentType: 'text/plain', immutable: true })).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it('GET returns the bytes; a missing object fails with ENOENT; other errors never include the secret', async () => {
    const ok = make(() => new Response(new Uint8Array([7, 8, 9]), { status: 200 }));
    expect([...(await ok.storage.get('k/x'))]).toEqual([7, 8, 9]);
    const missing = make(() => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 }));
    await expect(missing.storage.get('k/x')).rejects.toMatchObject({ code: 'ENOENT' });
    const broken = make(() => new Response('denied', { status: 403 }));
    const error = await broken.storage.get('k/x').catch((e) => e);
    expect(error).toMatchObject({ code: 'STORAGE_ERROR', status: 403 });
    expect(String(error.message)).not.toContain(SECRET);
  });

  it('refuses keys that could escape the bucket path, and a missing configuration', async () => {
    const { storage, calls } = make(() => new Response(null, { status: 200 }));
    for (const bad of ['', '../x', 'a/../b', 'a//b', '/a']) await expect(storage.get(bad)).rejects.toThrow('Invalid storage key');
    expect(calls).toHaveLength(0);
    expect(() => new R2Storage({ accountId: '', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' })).toThrow('not configured');
  });
});
