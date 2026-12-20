// Networking. The host phone is the server: other phones connect to it directly over
// WebRTC (PeerJS, using its free public signalling server), so no backend is needed.
// `?net=local` swaps in a BroadcastChannel transport so several tabs of one browser
// can play together offline, which is how the game is tested.

// Room numbers are only 1–9, so the prefix must be unlikely to clash with anyone else on the public server.
const PREFIX = 'mengjian-q7x4k-r';
const PING_MS = 3000;
const DEAD_MS = 11000;

/* ------------------------------ low-level transports ------------------------------ */

function peerHostTransport(code, h) {
  let peer;
  let closed = false;
  let n = 0;
  const conns = new Map();
  const start = () => {
    peer = new window.Peer(PREFIX + code);
    peer.on('open', () => h.status('open'));
    peer.on('connection', (conn) => {
      const id = 'c' + ++n;
      conns.set(id, conn);
      conn.on('open', () => h.connOpen(id));
      conn.on('data', (d) => h.data(id, d));
      const gone = () => {
        if (conns.delete(id)) h.connClose(id);
      };
      conn.on('close', gone);
      conn.on('error', gone);
    });
    peer.on('disconnected', () => {
      if (!closed) setTimeout(() => !closed && !peer.destroyed && peer.reconnect(), 1500);
    });
    peer.on('error', (e) => {
      if (e.type === 'unavailable-id') h.status('taken');
      else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) h.status('retry');
      else console.warn('peer error', e.type, e);
    });
  };
  start();
  return {
    send: (id, msg) => {
      const c = conns.get(id);
      if (c && c.open) c.send(msg);
    },
    drop: (id) => {
      conns.get(id)?.close();
      if (conns.delete(id)) h.connClose(id);
    },
    close: () => {
      closed = true;
      peer?.destroy();
    },
  };
}

function peerClientTransport(code, h) {
  let peer;
  let conn;
  let closed = false;
  const dial = () => {
    const c = (conn = peer.connect(PREFIX + code, { reliable: true }));
    // Ignore events from a connection we have already replaced.
    c.on('open', () => c === conn && h.open());
    c.on('data', (d) => c === conn && h.data(d));
    c.on('close', () => c === conn && h.lost());
    c.on('error', () => c === conn && h.lost());
  };
  const ensurePeer = () => {
    if (peer && !peer.destroyed) {
      if (peer.open) dial();
      else if (peer.disconnected) peer.reconnect();
      return;
    }
    peer = new window.Peer();
    peer.on('open', dial);
    peer.on('error', (e) => {
      if (e.type === 'peer-unavailable') h.noroom();
      else h.lost();
    });
    peer.on('disconnected', () => {
      if (!closed) setTimeout(() => !closed && !peer.destroyed && peer.reconnect(), 1500);
    });
  };
  return {
    connect: () => {
      try { conn?.close(); } catch { /* already gone */ }
      ensurePeer();
    },
    send: (msg) => conn?.open && conn.send(msg),
    close: () => {
      closed = true;
      peer?.destroy();
    },
  };
}

function localHostTransport(code, h) {
  const ch = new BroadcastChannel('mtally-local-' + code);
  const known = new Set();
  const probe = 'probe' + Math.random();
  let closed = false;
  ch.onmessage = ({ data }) => {
    if (data.to !== 'host') return;
    // Another tab asking whether this room is hosted (never our own probe).
    if (data.claimHost) return data.from !== probe && ch.postMessage({ to: data.from, hostTaken: true });
    if (!known.has(data.from)) {
      known.add(data.from);
      h.connOpen(data.from);
    }
    h.data(data.from, data.msg);
  };
  // Emulate PeerJS "ID taken" if another tab already hosts this room.
  const probeCh = new BroadcastChannel('mtally-local-' + code);
  let taken = false;
  probeCh.onmessage = ({ data }) => {
    if (data.to === probe && data.hostTaken && !taken && !closed) {
      taken = true;
      h.status('taken');
    }
  };
  probeCh.postMessage({ to: 'host', from: probe, claimHost: true });
  setTimeout(() => {
    probeCh.close();
    if (!taken && !closed) h.status('open');
  }, 300);
  return {
    send: (id, msg) => !closed && ch.postMessage({ to: id, msg }),
    drop: (id) => {
      if (known.delete(id)) h.connClose(id);
    },
    close: () => {
      closed = true;
      ch.close();
    },
  };
}

function localClientTransport(code, h) {
  const ch = new BroadcastChannel('mtally-local-' + code);
  const me = 'l' + Math.random().toString(36).slice(2, 8);
  let up = false;
  ch.onmessage = ({ data }) => {
    if (data.to !== me || !data.msg) return;
    if (!up) {
      up = true;
      h.open();
    }
    h.data(data.msg);
  };
  return {
    connect: () => {
      up = false;
      ch.postMessage({ to: 'host', from: me, msg: { t: 'knock' } });
    },
    send: (msg) => ch.postMessage({ to: 'host', from: me, msg }),
    close: () => ch.close(),
  };
}

/* ------------------------------ host / client with heartbeat ------------------------------ */

/**
 * Starts hosting room `code`.
 * handlers: onMessage(connId, msg), onLeave(connId), onStatus('open'|'taken'|'retry'),
 * onPing(connId) — lets the app notice a link it does not know (e.g. after the host page reloaded).
 */
export function hostRoom(code, { local, onMessage, onLeave, onStatus, onPing }) {
  const seen = new Map();
  const t = (local ? localHostTransport : peerHostTransport)(code, {
    status: onStatus,
    connOpen: (id) => seen.set(id, Date.now()),
    connClose: (id) => {
      seen.delete(id);
      onLeave(id);
    },
    data: (id, msg) => {
      seen.set(id, Date.now());
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'ping') {
        t.send(id, { t: 'pong' });
        return onPing?.(id);
      }
      if (msg.t === 'knock') return t.send(id, { t: 'pong' });
      onMessage(id, msg);
    },
  });
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, at] of seen) if (now - at > DEAD_MS) t.drop(id);
  }, PING_MS);
  return {
    send: t.send,
    drop: t.drop,
    close: () => {
      clearInterval(sweep);
      t.close();
    },
  };
}

/**
 * Joins room `code` and keeps the link alive, reconnecting on its own.
 * handlers: onOpen(), onMessage(msg), onStatus('connecting'|'open'|'lost'|'noroom').
 */
export function joinRoom(code, { local, onOpen, onMessage, onStatus }) {
  let state = 'connecting';
  let last = Date.now();
  let since = Date.now();
  let retry;
  const set = (s) => {
    if (state !== s) onStatus((state = s));
  };
  const reconnect = (why = 'lost') => {
    if (retry) return;
    set(why);
    retry = setTimeout(() => {
      retry = null;
      since = Date.now();
      set('connecting');
      t.connect();
    }, why === 'noroom' ? 3000 : 1500);
  };
  const t = (local ? localClientTransport : peerClientTransport)(code, {
    open: () => {
      last = Date.now();
      set('open');
      onOpen();
    },
    data: (msg) => {
      last = Date.now();
      if (msg?.t !== 'pong') onMessage(msg);
    },
    lost: () => reconnect('lost'),
    noroom: () => reconnect('noroom'),
  });
  const beat = setInterval(() => {
    const now = Date.now();
    if (state === 'open') {
      t.send({ t: 'ping' });
      if (now - last > DEAD_MS) reconnect('lost');
    } else if (state === 'connecting' && now - since > DEAD_MS) {
      reconnect('lost');
    }
  }, PING_MS);
  onStatus(state);
  t.connect();
  return {
    send: (msg) => t.send(msg),
    close: () => {
      clearInterval(beat);
      clearTimeout(retry);
      t.close();
    },
  };
}
