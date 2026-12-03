// Message link between the game on the big screen and the phones.
// It uses free public relays (MQTT over WebSocket). Everyone connects to all of them at once
// and sends every message through all of them, so one working relay is enough.
const RELAYS = ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt', 'wss://test.mosquitto.org:8081/'];
const PREFIX = 'pgk7/';
const enc = new TextEncoder(), dec = new TextDecoder();
const str = (s) => { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; };
const len = (n) => { const o = []; do { const d = n % 128; n = Math.floor(n / 128); o.push(n ? d | 128 : d); } while (n); return o; };
const packet = (head, body) => new Uint8Array([head, ...len(body.length), ...body]);
export const randomId = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');

// subs: topics to listen to (inside the room). onMsg(topic, object). onStatus(open relays, all relays).
export function link(room, { subs, onMsg, onStatus }) {
  const base = PREFIX + room + '/';
  const conns = RELAYS.map((url) => ({ url, ws: null, ready: false, buf: new Uint8Array(0), ping: 0, retry: 0, wait: 800 }));
  let closed = false;
  const status = () => onStatus && onStatus(conns.filter((c) => c.ready).length, conns.length);

  function open(c) {
    if (closed) return;
    clearTimeout(c.retry);
    let ws;
    try { ws = new WebSocket(c.url, 'mqtt'); } catch (e) { c.retry = setTimeout(() => open(c), 3000); return; }
    c.ws = ws; c.buf = new Uint8Array(0); ws.binaryType = 'arraybuffer';
    ws.onopen = () => ws.send(packet(0x10, [...str('MQTT'), 4, 2, 0, 30, ...str('pg' + randomId(12))]));
    ws.onmessage = (ev) => read(c, ws, new Uint8Array(ev.data));
    ws.onerror = () => {};
    ws.onclose = () => {
      if (c.ws !== ws) return;
      c.ready = false; clearInterval(c.ping); status();
      if (closed) return;
      c.retry = setTimeout(() => open(c), c.wait); c.wait = Math.min(c.wait * 1.6, 5000);
    };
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
        c.ready = true; c.wait = 800; clearInterval(c.ping);
        c.ping = setInterval(() => { if (ws.readyState === 1) ws.send(new Uint8Array([0xc0, 0])); }, 20000);
        status();
      } else if (type === 3) {                                // a message
        const tl = (b[j] << 8) | b[j + 1], topic = dec.decode(b.subarray(j + 2, j + 2 + tl));
        if (topic.startsWith(base) && j + 2 + tl < j + n) {
          let msg = null;
          try { msg = JSON.parse(dec.decode(b.subarray(j + 2 + tl, j + n))); } catch (e) {}
          if (msg && typeof msg === 'object') { try { onMsg(topic.slice(base.length), msg); } catch (e) { console.error(e); } }
        }
      }
      i = j + n;
    }
    c.buf = b.slice(i);
  }
  conns.forEach(open);

  return {
    // keep = the relay remembers the message and hands it to anyone who joins later
    send(topic, obj, keep) {
      const p = packet(0x30 | (keep ? 1 : 0), [...str(base + topic), ...enc.encode(JSON.stringify(obj))]);
      let sent = 0;
      for (const c of conns) if (c.ready && c.ws.readyState === 1) { try { c.ws.send(p); sent++; } catch (e) {} }
      return sent;
    },
    // Call when the page becomes visible again: dead connections are reopened at once
    wake() { for (const c of conns) if (!c.ws || c.ws.readyState > 1) { c.wait = 800; open(c); } },
    get open() { return conns.filter((c) => c.ready).length; },
    close() { closed = true; for (const c of conns) { clearTimeout(c.retry); clearInterval(c.ping); try { c.ws.close(); } catch (e) {} } },
  };
}
