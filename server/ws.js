// Minimal RFC 6455 server side: handshake, frame parsing, frame writing.
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 8 * 1024 * 1024; // pieces are 2 MiB; anything far beyond that is not a sync client

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

/**
 * Complete the websocket upgrade on `socket` and return a small connection object.
 * handlers: { onText(string), onBinary(Buffer), onClose() }
 */
export function acceptWebSocket(req, socket, handlers) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return null; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);

  let closed = false;
  const conn = {
    sendJson: (obj) => { if (!closed) socket.write(frame(1, Buffer.from(JSON.stringify(obj)))); },
    sendBinary: (buf) => { if (!closed) socket.write(frame(2, buf)); },
    close: (code = 1000) => {
      if (closed) return;
      closed = true;
      const body = Buffer.alloc(2); body.writeUInt16BE(code);
      try { socket.end(frame(8, body)); } catch {}
      handlers.onClose?.();
    },
  };

  let buf = Buffer.alloc(0), parts = [], partsLen = 0, partOp = 0;
  socket.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (closed || buf.length < 2) return;
      const fin = buf[0] & 0x80, opcode = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return conn.close(1009);
        len = Number(big); off = 10;
      }
      if (!masked || len > MAX_MESSAGE) return conn.close(masked ? 1009 : 1002); // clients must mask
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + len);
      if (opcode === 8) return conn.close();
      if (opcode === 9) { socket.write(frame(10, payload)); continue; }
      if (opcode === 10) continue;
      if (opcode !== 0) partOp = opcode;
      parts.push(payload); partsLen += len;
      if (partsLen > MAX_MESSAGE) return conn.close(1009);
      if (!fin) continue;
      const whole = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      parts = []; partsLen = 0;
      try {
        if (partOp === 1) handlers.onText(whole.toString('utf8'));
        else if (partOp === 2) handlers.onBinary(whole);
      } catch (err) {
        handlers.onError?.(err);
        return conn.close(1011);
      }
    }
  });
  socket.on('close', () => { if (!closed) { closed = true; handlers.onClose?.(); } });
  socket.on('error', () => {});
  return conn;
}
