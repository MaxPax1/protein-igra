// Message link between the game on the big screen and the phones.
// It uses free public relays (MQTT over WebSocket). Everyone connects to all of them at once
// and sends every message through all of them, so one working relay is enough and the fastest copy wins.
const RELAYS = [
  { url: 'wss://broker.hivemq.com:8884/mqtt' },
  { url: 'wss://broker.emqx.io:8084/mqtt' },
  { url: 'wss://test.mosquitto.org:8081/' },
  { url: 'wss://public.cloud.shiftr.io:443/mqtt', user: 'public', pass: 'public' },   // on the normal https port, for networks that block the other ports
];
const PREFIX = 'pgk7/';
const PING_EVERY = 3000;     // a tiny "are you there" to every relay
const SILENT_MAX = 7500;     // a relay that said nothing for this long is treated as dead, even if the socket still looks open
const SAME_WITHIN = 300;     // the same message comes once from every relay: copies inside this window are dropped
const enc = new TextEncoder(), dec = new TextDecoder();
const str = (s) => { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; };
const len = (n) => { const o = []; do { const d = n % 128; n = Math.floor(n / 128); o.push(n ? d | 128 : d); } while (n); return o; };
const packet = (head, body) => new Uint8Array([head, ...len(body.length), ...body]);
const PING = new Uint8Array([0xc0, 0]);
export const randomId = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');

// subs: topics to listen to (inside the room). onMsg(topic, object). onStatus(open relays, all relays).
export function link(room, { subs, onMsg, onStatus }) {
  const base = PREFIX + room + '/';
  const conns = RELAYS.map((r) => ({ ...r, ws: null, ready: false, buf: new Uint8Array(0), ping: 0, retry: 0, dead: 0, wait: 150, rx: 0, rxN: 0, born: 0, okT: 0 }));
  const recent = new Map();
  let closed = false;
  const status = () => { if (onStatus) { try { onStatus(conns.filter((c) => c.ready).length, conns.length); } catch (e) { console.error(e); } } };

  // Throw a connection away and open a new one: at once (now) or after a pause that grows while the relay keeps failing
  function drop(c, now) {
    const ws = c.ws, was = c.ready;
    c.ws = null; c.ready = false; clearInterval(c.ping); clearTimeout(c.dead); clearTimeout(c.retry);
    if (ws) { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; try { ws.close(); } catch (e) {} }
    if (was) status();
    if (closed) return;
    const lived = c.okT && performance.now() - c.okT > 10000;
    c.okT = 0;
    if (lived) c.wait = 150;                                   // it worked for a while: try again almost at once
    c.retry = setTimeout(() => open(c), now ? 0 : c.wait);
    c.wait = Math.min(c.wait * 2, 4000);
  }
  function open(c) {
    if (closed) return;
    clearTimeout(c.retry); clearTimeout(c.dead); clearInterval(c.ping);
    let ws;
    try { ws = new WebSocket(c.url, 'mqtt'); } catch (e) { c.retry = setTimeout(() => open(c), 3000); return; }
    c.ws = ws; c.ready = false; c.buf = new Uint8Array(0); c.born = performance.now(); ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      const flags = 2 | (c.user ? 0x80 : 0) | (c.pass ? 0x40 : 0);
      ws.send(packet(0x10, [...str('MQTT'), 4, flags, 0, 30, ...str('pg' + randomId(12)), ...(c.user ? str(c.user) : []), ...(c.pass ? str(c.pass) : [])]));
    };
    // The wall clock on purpose: it keeps running while a phone sleeps, so after waking a dead socket is seen as silent at once
    ws.onmessage = (ev) => { if (c.ws === ws) { c.rx = Date.now(); c.rxN++; read(c, ws, new Uint8Array(ev.data)); } };
    ws.onerror = () => {};
    ws.onclose = () => { if (c.ws === ws) drop(c, false); };
    c.dead = setTimeout(() => { if (c.ws === ws && !c.ready) drop(c, false); }, 9000);   // a blocked port can hang for a very long time
  }
  function read(c, ws, chunk) {
    const b = new Uint8Array(c.buf.length + chunk.length); b.set(c.buf); b.set(chunk, c.buf.length);
    let i = 0;
    while (i < b.length) {
      let n = 0, mul = 1, j = i + 1, whole = false;
      while (j < b.length) { const d = b[j++]; n += (d & 127) * mul; mul *= 128; if (!(d & 128)) { whole = true; break; } }
      if (!whole || j + n > b.length) break;                 // the rest of this packet has not arrived yet
      const type = b[i] >> 4;
      if (type === 2 && b[j + 1] === 0) {                     // connected: ask for our topics
        const body = [0, 1]; subs.forEach((t) => body.push(...str(base + t), 0));
        ws.send(packet(0x82, body));
        c.ready = true; c.rx = Date.now(); c.okT = performance.now(); clearTimeout(c.dead); clearInterval(c.ping);
        c.ping = setInterval(() => {
          if (c.ws !== ws) return;
          if (Date.now() - c.rx > SILENT_MAX) return drop(c, true);   // the socket looks open, but nothing comes through any more
          if (ws.readyState === 1) { try { ws.send(PING); } catch (e) {} }
        }, PING_EVERY);
        status();
      } else if (type === 2) {                                // the relay refused us
        drop(c, false); return;
      } else if (type === 3) {                                // a message
        const tl = (b[j] << 8) | b[j + 1], topic = dec.decode(b.subarray(j + 2, j + 2 + tl));
        if (topic.startsWith(base) && j + 2 + tl < j + n) {
          const text = dec.decode(b.subarray(j + 2 + tl, j + n)), key = topic + '\n' + text, now = performance.now();
          if (!(recent.get(key) > now - SAME_WITHIN)) {       // the first copy of this message
            recent.set(key, now);
            if (recent.size > 300) for (const [k, t] of recent) if (t < now - SAME_WITHIN) recent.delete(k);
            let msg = null;
            try { msg = JSON.parse(text); } catch (e) {}
            if (msg && typeof msg === 'object') { try { onMsg(topic.slice(base.length), msg); } catch (e) { console.error(e); } }
          }
        }
      }
      i = j + n;
    }
    if (c.ws === ws) c.buf = b.slice(i);
  }
  conns.forEach(open);

  return {
    // keep = the relay remembers the message and hands it to anyone who joins later
    send(topic, obj, keep) {
      const p = packet(0x30 | (keep ? 1 : 0), [...str(base + topic), ...enc.encode(JSON.stringify(obj))]);
      let sent = 0;
      for (const c of conns) {
        if (!c.ready || !c.ws || c.ws.readyState !== 1 || c.ws.bufferedAmount > 200000) continue;   // a jammed socket is skipped: old news must not queue up
        try { c.ws.send(p); sent++; } catch (e) {}
      }
      return sent;
    },
    // Call when the page becomes visible again or the network comes back. Dead connections are reopened at once.
    // Connections that still look open are asked for a sign of life, and replaced if none comes: after a locked
    // screen a socket often looks fine for many seconds although nothing arrives through it any more.
    // hard = the page was away for long enough that every relay has certainly hung up: do not even ask, reconnect.
    wake(hard) {
      const now = performance.now();
      for (const c of conns) {
        if (hard || !c.ws || c.ws.readyState > 1 || (!c.ready && now - c.born > 3000)) { c.wait = 150; drop(c, true); continue; }
        if (!c.ready) continue;
        const ws = c.ws, rxN = c.rxN;
        try { ws.send(PING); } catch (e) {}
        setTimeout(() => { if (c.ws === ws && c.rxN === rxN) { c.wait = 150; drop(c, true); } }, 700);
      }
    },
    get open() { return conns.filter((c) => c.ready).length; },
    get all() { return conns.length; },
    close() { closed = true; for (const c of conns) { clearTimeout(c.retry); clearTimeout(c.dead); clearInterval(c.ping); try { c.ws.close(); } catch (e) {} } },
  };
}
