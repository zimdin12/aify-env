// Whether an agent's hermes gateway is live, asked of the gateway itself (0.9.10).
//
// A gateway is `hermes dashboard` on the agent's port. It serves an index page carrying its session token and a
// `/api/ws` WebSocket that the agent's visible TUI and comms' delivery loop both attach to. It is LIVE only when that
// socket opens: on 2026-06-04 a gateway served its index while `/api/ws` closed (4403), and an index-only check called
// it ready.
//
// THE PAGE IS READ ONLY FOR A TOKEN NOBODY OFFERED. Hermes 1.0.8 no longer writes the token into its page: any local
// account can fetch it. A launcher that recovers its gateway holds the token it minted and sends it with `prepare`, and
// a socket that opens with it is that gateway: hermes closes it on any other. An older launcher sends none, and an
// older hermes still answers it through the page.
//
// A WRONG TOKEN IS ASKED TOO, and must be refused: a program that opens for any token proves nothing about ours.
//
// The launcher starts the gateway, because the gateway carries the agent's own environment and folder (hermes runs the
// agent's tools in it); aify-env only asks it. Fetch and WebSocket are injected, so tests drive a fake hermes.

import crypto from 'node:crypto';

const WS_VERIFY_MS = 5000;

const wsUrlFor = (port, token) => `ws://127.0.0.1:${port}/api/ws?token=${token}`;

/** The token a live gateway's index carries, or a thrown reason. */
async function scrapeToken(port, fetchImpl, timeoutMs) {
  // BOUNDED: a gateway that accepts and never answers held the agent's book queue for undici's default (review of
  // a76e7da, F3: unanswered after 20 s, while the launcher's request gives up at 15 s).
  const response = await fetchImpl(`http://127.0.0.1:${port}/`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
  if (!response || response.ok === false) throw new Error(`the gateway index on port ${port} answered ${response?.status ?? '?'}`);
  const match = String(await response.text()).match(/__HERMES_SESSION_TOKEN__\s*=\s*"([^"]+)"/);
  if (!match) throw new Error(`the gateway index on port ${port} carries no session token`);
  return match[1];
}

/**
 * Whether `/api/ws` opens with `token`; hermes refuses a wrong one before it opens. A socket that says nothing in time is
 * thrown: neither proven nor refused. It is closed at once, so it never lingers as a session.
 */
function opensWith(port, token, WebSocketImpl, timeoutMs) {
  return new Promise((resolve, reject) => {
    let socket;
    const answered = (opens) => { clearTimeout(timer); try { socket.close(); } catch {} resolve(opens); };
    const timer = setTimeout(() => { try { socket?.close(); } catch {} reject(new Error(`the gateway socket on port ${port} did not answer within ${timeoutMs} ms`)); }, timeoutMs);
    try { socket = new WebSocketImpl(wsUrlFor(port, token)); }
    catch (error) { clearTimeout(timer); reject(error); return; }
    socket.addEventListener('open', () => answered(true));
    // Either one: a refused handshake can end in a close alone. After `open` both change nothing.
    for (const ended of ['error', 'close']) socket.addEventListener(ended, () => answered(false));
  });
}

/**
 * The gateway serving on `port`, proven by its socket, or null. `token` is the one it was started with, when known.
 * @returns {Promise<{port: number, token: string, wsUrl: string}|null>}
 */
export async function probeGateway({ port, token: offered = null, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket, timeoutMs = WS_VERIFY_MS }) {
  try {
    const token = offered ?? await scrapeToken(port, fetchImpl, timeoutMs);
    if (!await opensWith(port, token, WebSocketImpl, timeoutMs)) return null;
    if (await opensWith(port, crypto.randomBytes(32).toString('base64url'), WebSocketImpl, timeoutMs)) return null;
    return { port, token, wsUrl: wsUrlFor(port, token) };
  } catch { return null; }
}
