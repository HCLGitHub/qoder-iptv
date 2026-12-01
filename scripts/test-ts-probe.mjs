// Run: node --test scripts/test-ts-probe.mjs
// 4K/HEVC 直连 TS 起播预检：结构判定与首段抓取（本地 HTTP 服务，无外网）。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { checkTsChunk, probeTsStream } from '../src/core/tsProbe.js';

const PKT = 188;

function tsBuffer(packets, opt = {}) {
  const data = new Uint8Array(packets * PKT);
  for (let p = 0; p < packets; p++) {
    const off = p * PKT;
    data[off] = 0x47;
    data[off + 1] = opt.tei ? 0x80 : 0x00;
    data[off + 2] = 0x00;
    data[off + 3] = 0x10;
    for (let i = 4; i < PKT; i++) data[off + i] = (p + i) & 0xff;
  }
  return data;
}

function m2tsBuffer(packets) {
  const data = new Uint8Array(packets * 192);
  for (let p = 0; p < packets; p++) {
    const off = p * 192;
    data[off] = 0x00;
    data[off + 1] = 0x00;
    data[off + 2] = 0x00;
    data[off + 3] = 0x00;
    const pkt = tsBuffer(1);
    data.set(pkt, off + 4);
  }
  return data;
}

test('valid 188-byte TS passes', () => {
  const r = checkTsChunk(tsBuffer(64));
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'ts');
  assert.ok(r.ratio > 0.99);
});

test('leading junk before the first packet still aligns', () => {
  const body = tsBuffer(64);
  const data = new Uint8Array(body.length + 7);
  data.set([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03], 0);
  data.set(body, 7);
  assert.equal(checkTsChunk(data).ok, true);
});

test('192-byte M2TS passes', () => {
  const r = checkTsChunk(m2tsBuffer(64));
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'm2ts');
});

test('html error page is rejected', () => {
  const txt = '<html><body>404 Not Found</body></html>'.repeat(200);
  const r = checkTsChunk(new TextEncoder().encode(txt));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-sync');
});

test('empty or tiny body is rejected', () => {
  assert.equal(checkTsChunk(new Uint8Array(0)).reason.startsWith('short'), true);
  assert.equal(checkTsChunk(new Uint8Array(300)).ok, false);
});

test('loss of sync mid-stream is rejected', () => {
  const data = tsBuffer(64);
  for (let p = 30; p < 64; p++) data[p * PKT] = 0x00;
  const r = checkTsChunk(data);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-sync');
});

test('many transport-error packets are rejected', () => {
  const r = checkTsChunk(tsBuffer(64, { tei: true }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'tei');
});

function serve(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, url: 'http://127.0.0.1:' + srv.address().port + '/live.ts' });
    });
  });
}

test('probeTsStream accepts a live-like TS response', async () => {
  const body = Buffer.from(tsBuffer(200));
  const { srv, url } = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    res.end(body);
  });
  try {
    const r = await probeTsStream(url, { bytes: 32768, timeoutMs: 2000 });
    assert.equal(r.ok, true);
    assert.equal(r.mode, 'ts');
  } finally {
    srv.close();
  }
});

test('probeTsStream rejects http errors and non-TS bodies', async () => {
  const bad = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>error</html>'.repeat(400));
  });
  const err = await serve((req, res) => {
    res.writeHead(500);
    res.end('boom');
  });
  try {
    const a = await probeTsStream(bad.url, { timeoutMs: 2000 });
    assert.equal(a.ok, false);
    const b = await probeTsStream(err.url, { timeoutMs: 2000 });
    assert.equal(b.ok, false);
    assert.equal(b.reason, 'http 500');
  } finally {
    bad.srv.close();
    err.srv.close();
  }
});

test('probeTsStream reports aborted probes as inconclusive', async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  const r = await probeTsStream('http://127.0.0.1:1/none.ts', { signal: ctrl.signal });
  assert.equal(r.ok, null);
});
