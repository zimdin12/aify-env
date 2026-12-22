// A hermes gateway is live only when its socket opens: an index that serves while /api/ws refuses is not live
// (2026-06-04). Driven against a fake: index and socket are stand-ins, nothing listens.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { probeGateway } from '../lib/hermes-gateway-probe.mjs';
import { freePort } from './_free-port.mjs';

const PORT = await freePort();
const TOKEN = 'tok-123';
const page = `<script>window.__HERMES_SESSION_TOKEN__ = "${TOKEN}";</script>`;

function fake({ serves = true, socket = true } = {}) {
  const fetchImpl = async () => {
    if (!serves) throw new Error('ECONNREFUSED');
    return { ok: true, text: async () => page };
  };
  class WebSocketImpl {
    #listeners = {};
    constructor(url) { this.url = url; setImmediate(() => this.#listeners[socket === 'any' || (socket && url.endsWith(`token=${TOKEN}`)) ? 'open' : 'error']?.()); }
    addEventListener(name, listener) { this.#listeners[name] = listener; }
    close() {}
  }
  return { fetchImpl, WebSocketImpl };
}

test('A LIVE GATEWAY is found by its socket, with the url the delivery loop attaches to', async () => {
  assert.deepEqual(await probeGateway({ port: PORT, ...fake() }),
    { port: PORT, token: TOKEN, wsUrl: `ws://127.0.0.1:${PORT}/api/ws?token=${TOKEN}` });
});

test('NOT LIVE: nothing serving, an index whose socket refuses, or an index with no token', async () => {
  assert.equal(await probeGateway({ port: PORT, ...fake({ serves: false }) }), null);
  assert.equal(await probeGateway({ port: PORT, ...fake({ socket: false }) }), null, 'the 2026-06-04 shape');
  const blank = { fetchImpl: async () => ({ ok: true, text: async () => '<html></html>' }), WebSocketImpl: fake().WebSocketImpl };
  assert.equal(await probeGateway({ port: PORT, ...blank }), null);
});

test('A PROGRAM THAT OPENS FOR ANY TOKEN IS NOT A GATEWAY, offered token or page token', async () => {
  assert.equal(await probeGateway({ port: PORT, token: TOKEN, ...fake({ socket: 'any' }) }), null);
  assert.equal(await probeGateway({ port: PORT, ...fake({ socket: 'any' }) }), null);
});

test('AN OFFERED TOKEN IS PROVEN BY THE SOCKET ALONE: hermes 1.0.8 serves a page without one', async () => {
  // As hermes 1.0.8 does: the page carries no token, and /api/ws opens for the token it was started with, only.
  const asked = [];
  class Socket {
    #listeners = {};
    constructor(url) { asked.push(url); setImmediate(() => this.#listeners[new URL(url).searchParams.get('token') === TOKEN ? 'open' : 'error']?.()); }
    addEventListener(name, listener) { this.#listeners[name] = listener; }
    close() {}
  }
  const io = { fetchImpl: async () => { throw new Error('the page was read, though the token was offered'); }, WebSocketImpl: Socket };
  assert.deepEqual(await probeGateway({ port: PORT, token: TOKEN, ...io }),
    { port: PORT, token: TOKEN, wsUrl: `ws://127.0.0.1:${PORT}/api/ws?token=${TOKEN}` });
  assert.equal(await probeGateway({ port: PORT, token: 'another', ...io }), null, 'a gateway started with another token is not this one');
  assert.equal(asked.length, 3, 'CONTROL: the socket was asked with the token, a wrong one, and the other token');
});

test('A GATEWAY THAT ACCEPTS AND NEVER ANSWERS is not live, and the probe says so within its bound', async (t) => {
  // It ran inside the agent's book queue unbounded: a relaunch queued behind it and timed out (review of a76e7da, F3).
  const net = await import('node:net');
  const held = [];
  const server = net.createServer((socket) => { held.push(socket); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const socket of held) socket.destroy(); server.close(); });
  const started = Date.now();
  assert.equal(await probeGateway({ port: server.address().port, timeoutMs: 300 }), null);
  const took = Date.now() - started;
  assert.ok(held.length > 0, 'CONTROL: the probe really reached the silent listener');
  assert.ok(took < 3000, `the probe waited ${took} ms on a gateway that never answers`);
});
