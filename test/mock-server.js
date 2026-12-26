// Minimal in-memory stand-in for a Sync vault server, for exercising the client's
// framing and sequencing. Its replies to push follow what the real server was
// observed to send: {res:'ok'} for folders, deletions, empty files and content it
// already holds; otherwise {res:'next'}, {op:'next'} between pieces, {op:'ok'} at the end.
import http from 'node:http';
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

export function startMockServer({ token = 'tok', vaultId = 'vault1', keyhash, pieceSize = 1000 } = {}) {
  const records = [];      // { uid, path, hash, ..., data }
  const seenInits = [];
  const seenOrigins = [];
  let uid = 0;
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    seenOrigins.push(req.headers.origin);
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const sendJson = (o) => socket.write(frame(1, Buffer.from(JSON.stringify(o))));
    const sendBin = (b) => socket.write(frame(2, b));
    const publicRec = ({ data, ...r }) => ({ op: 'push', ...r });
    let pending = null;    // upload in progress
    let buf = Buffer.alloc(0), parts = [], partOp = 0;

    const onMessage = (opcode, payload) => {
      if (opcode === 8) return socket.end(frame(8, Buffer.alloc(0)));
      if (opcode === 2) {
        if (!pending) return sendJson({ err: 'unexpected binary' });
        pending.chunks.push(payload);
        if (--pending.left > 0) return sendJson({ op: 'next' });
        const rec = { ...pending.meta, uid: ++uid, data: Buffer.concat(pending.chunks) };
        pending = null; records.push(rec);
        sendJson({ op: 'ok' }); // observed live after the last piece
        return sendJson(publicRec(rec));
      }
      const m = JSON.parse(payload.toString());
      if (m.op === 'ping') return sendJson({ op: 'pong' });
      if (m.op === 'init') {
        seenInits.push(m);
        if (m.token !== token || m.id !== vaultId || m.keyhash !== keyhash) return sendJson({ res: 'err', msg: 'Invalid credentials' });
        sendJson({ res: 'ok', perFileMax: 5 * 1024 * 1024, userId: 7 });
        const latest = new Map();
        for (const r of records) if (r.uid > m.version) latest.set(r.path, r);
        for (const r of latest.values()) if (!(m.initial && r.deleted)) sendJson(publicRec(r));
        return sendJson({ op: 'ready', version: uid });
      }
      if (m.op === 'pull') {
        const r = records.find((x) => x.uid === m.uid);
        if (!r) return sendJson({ err: 'not found' });
        if (r.deleted) return sendJson({ deleted: true });
        const pieces = Math.ceil(r.data.length / pieceSize);
        sendJson({ size: r.data.length, pieces });
        for (let i = 0; i < pieces; i++) sendBin(r.data.subarray(i * pieceSize, (i + 1) * pieceSize));
        return;
      }
      if (m.op === 'push') {
        const { op, pieces, ...meta } = m;
        meta.size = meta.size || 0; meta.device = 'mock';
        const known = pieces && records.find((r) => r.hash === meta.hash && r.data.length === meta.size);
        if (meta.folder || meta.deleted || !pieces || known) {
          const rec = { ...meta, uid: ++uid, data: known ? known.data : Buffer.alloc(0) };
          records.push(rec); sendJson({ res: 'ok' });
          return sendJson(publicRec(rec));
        }
        pending = { meta, left: pieces, chunks: [] };
        return sendJson({ res: 'next' });
      }
      if (m.op === 'size') return sendJson({ res: 'ok', size: records.reduce((n, r) => n + r.data.length, 0) });
      if (m.op === 'deleted') return sendJson({ items: records.filter((r) => r.deleted).map(publicRec) });
      if (m.op === 'history') return sendJson({ items: records.filter((r) => r.path === m.path).map(publicRec), more: false });
      sendJson({ err: 'unknown op' });
    };

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const fin = buf[0] & 0x80, opcode = buf[0] & 0x0f, masked = buf[1] & 0x80;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) return;
        const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
        if (masked) { const k = buf.subarray(off, off + 4); for (let i = 0; i < len; i++) payload[i] ^= k[i & 3]; }
        buf = buf.subarray(off + maskLen + len);
        if (opcode === 9) { socket.write(frame(10, payload)); continue; }
        if (opcode === 10) continue;
        if (opcode !== 0) partOp = opcode;
        parts.push(payload);
        if (fin) { const whole = Buffer.concat(parts); parts = []; onMessage(partOp, whole); }
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    host: '127.0.0.1:' + server.address().port, records, seenInits, seenOrigins,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  })));
}
