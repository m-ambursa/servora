import { describe, expect, it } from 'vitest';
import { EMPTY_SHA256, presignUrl, rfc3986, signRequest } from './sigv4.js';

// Worked examples from the AWS S3 documentation ("Signature Calculations for the Authorization
// Header" and "Authenticating Requests: Using Query Parameters").
const creds = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
};
const now = new Date('2013-05-24T00:00:00Z');

describe('SigV4', () => {
  it('matches the AWS presigned GET example', () => {
    const url = presignUrl(creds, {
      method: 'GET',
      origin: 'https://examplebucket.s3.amazonaws.com',
      path: '/test.txt',
      expiresInSeconds: 86_400,
      now,
    });
    expect(url).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt' +
        '?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
        '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request' +
        '&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host' +
        '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );
  });

  it('matches the AWS GET Object (Range header) example', () => {
    const headers = signRequest(creds, {
      method: 'GET',
      origin: 'https://examplebucket.s3.amazonaws.com',
      path: '/test.txt',
      headers: { range: 'bytes=0-9' },
      payloadHash: EMPTY_SHA256,
      now,
    });
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
    expect(headers['x-amz-date']).toBe('20130524T000000Z');
  });

  it('signs content type and length into upload URLs', () => {
    const url = new URL(
      presignUrl(creds, {
        method: 'PUT',
        origin: 'https://bucket.s3.eu-west-2.amazonaws.com',
        path: '/quarantine/abc/def',
        headers: { 'content-type': 'application/pdf', 'content-length': '1234' },
        expiresInSeconds: 600,
        now,
      }),
    );
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600');
  });

  it('encodes per RFC 3986', () => {
    expect(rfc3986("a b!'()*")).toBe('a%20b%21%27%28%29%2A');
  });
});
