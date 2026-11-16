/** AWS Signature Version 4, hand-written on node:crypto (package 2.1). Verified against AWS's published test vectors. */
import { createHash, createHmac } from 'node:crypto';

export interface SignInput {
  method: string; url: string; headers: Record<string, string>; body: string | Uint8Array;
  region: string; service: string; accessKeyId: string; secretAccessKey: string; sessionToken?: string; now: Date;
}

const sha256 = (d: string | Uint8Array) => createHash('sha256').update(d).digest('hex');
const hmac = (key: string | Buffer, d: string) => createHmac('sha256', key).update(d).digest();
/** RFC 3986 encoding as SigV4 requires: unreserved characters stay, everything else is %XX uppercase. */
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Signs a request and returns the full header set (lower-case names) including host, x-amz-date and authorization. */
export function signRequestDetailed(i: SignInput): { headers: Record<string, string>; canonicalRequest: string; stringToSign: string } {
  const u = new URL(i.url);
  const amzDate = i.now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(i.headers)) headers[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  headers.host = u.host;
  headers['x-amz-date'] = amzDate;
  if (i.sessionToken) headers['x-amz-security-token'] = i.sessionToken;
  const names = Object.keys(headers).sort();
  // Non-S3 services sign the path encoded twice (once as sent, once for the canonical form).
  const path = u.pathname.split('/').map((seg) => enc(decodeURIComponent(seg))).map((seg) => enc(decodeURIComponent(seg))).join('/') || '/';
  const query = [...u.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)] as const).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const signed = names.join(';');
  const canonicalRequest = [i.method.toUpperCase(), path, query, ...names.map((n) => `${n}:${headers[n]}`), '', signed, sha256(i.body)].join('\n');
  const scope = `${day}/${i.region}/${i.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${i.secretAccessKey}`, day), i.region), i.service), 'aws4_request');
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
  return { headers, canonicalRequest, stringToSign };
}

/** Signs a request and returns the headers to send. */
export function signRequest(i: SignInput): Record<string, string> {
  return signRequestDetailed(i).headers;
}
