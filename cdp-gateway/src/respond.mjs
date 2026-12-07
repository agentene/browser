// HTTP response helpers.

import { createHash } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { PUBLIC_FALLBACK } from './config.mjs';

export function refuseUpgrade(socket, status) {
  if (socket.destroyed || socket.writableEnded) return;
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] || 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// The public host:port the client dialed (nginx passes the original Host through).
export function publicHost(req) {
  return req.headers.host || PUBLIC_FALLBACK;
}

// The path a request is routed by, or null for one that must be refused.
// nginx routes the raw request target; the WHATWG URL parser reads more
// into it: a backslash is a slash, tabs and newlines are dropped, and a
// leading // introduces a host. Only targets both read alike get through:
// origin-form, not //, no backslash, no whitespace or control characters.
export function requestPath(req) {
  const target = req.url || '';
  if (!target.startsWith('/') || target.startsWith('//') || /[\\\x00-\x20\x7f]/.test(target)) return null;
  return new URL(target, 'http://gateway').pathname;
}

// An error a route answers with its own status instead of 500.
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// A JSON request body, at most `limit` bytes.
export async function readJson(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'request body is not JSON');
  }
}

export function send(res, status, body, type = 'application/json; charset=UTF-8') {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(payload);
}

// A static script (routes-console.mjs): `no-cache` — stored, but validated
// with the server before every use — with a strong ETag, so a page load
// after a changeless reload is answered with a 304 instead of the file
// (the console's scripts are about 100 KB together). The tag is the
// content's hash: it changes exactly when the script does, whatever the
// gateway's version or uptime. (nginx weakens it to W/"..." when it
// compresses on the way out; that is matched here.)
export function sendScript(res, req, body, type, precomputedEtag) {
  const etag = precomputedEtag ?? `"${createHash('sha256').update(body).digest('hex')}"`;
  // only a GET or HEAD may be answered with a 304
  if ((req.method === 'GET' || req.method === 'HEAD') && matches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: etag });
  res.end(body);
}

// If-None-Match (RFC 9110 §13.1.2): a list of entity tags, or * for any
// representation. The comparison is weak here, so W/"..." matches "...".
function matches(header, etag) {
  if (typeof header !== 'string') return false;
  return header.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || t.replace(/^W\//, '') === etag;
  });
}
