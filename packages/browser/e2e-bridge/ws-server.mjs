// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// A minimal RFC 6455 server: text frames only (CDP), with fragmentation, ping and close. It avoids
// a dependency on `ws`, which this package does not declare.

import { createHash } from "node:crypto";
import { createServer } from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(opcode, payload) {
  const n = payload.length;
  const head =
    n < 126
      ? Buffer.from([0x80 | opcode, n])
      : n < 65536
        ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), Buffer.alloc(8)]);
  if (n >= 65536) head.writeBigUInt64BE(BigInt(n), 2);
  return Buffer.concat([head, payload]);
}

// `parseRequest` runs on the URL before the handshake; if it throws, the upgrade gets a 400, and
// its result goes to `onConnection` as the third argument.
/**
 * @param {(socket: any, url: string, parsed: any) => void} onConnection
 * @param {(url: string) => any} [parseRequest]
 * @returns {import("node:http").Server}
 */
export function createWsServer(onConnection, parseRequest = () => undefined) {
  // `socket` has send, close, onmessage and onclose.
  const server = createServer((req, res) => {
    if (req.url === "/__health") res.end("ok");
    else res.writeHead(404).end();
  });
  server.on("upgrade", (req, tcp) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) return tcp.destroy();
    let parsed;
    try {
      parsed = parseRequest(req.url ?? "/");
    } catch (error) {
      console.error(`[e2e-bridge] refused upgrade ${req.url}: ${error}`);
      tcp.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const accept = createHash("sha1")
      .update(key + GUID)
      .digest("base64");
    tcp.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    tcp.setNoDelay(true);
    let closed = false;
    const socket = {
      onmessage: undefined,
      onclose: undefined,
      send(text) {
        if (!closed) tcp.write(frame(1, Buffer.from(text)));
      },
      close() {
        if (!closed) tcp.write(frame(8, Buffer.alloc(0)));
        tcp.end();
      },
    };
    const finish = function () {
      if (closed) return;
      closed = true;
      socket.onclose?.();
    };
    let buf = Buffer.alloc(0);
    let parts = [];
    tcp.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const fin = (buf[0] & 0x80) !== 0;
        const opcode = buf[0] & 15;
        let len = buf[1] & 127;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const masked = (buf[1] & 128) !== 0;
        if (buf.length < off + (masked ? 4 : 0) + len) return;
        const mask = masked ? buf.subarray(off, off + 4) : undefined;
        if (masked) off += 4;
        const payload = Buffer.from(buf.subarray(off, off + len));
        buf = buf.subarray(off + len);
        if (mask) for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
        if (opcode === 8) {
          if (!closed) tcp.write(frame(8, payload.subarray(0, 2)));
          tcp.end();
          finish();
          return;
        }
        if (opcode === 9) tcp.write(frame(10, payload));
        else if (opcode === 1 || opcode === 2 || opcode === 0) {
          parts.push(payload);
          if (fin) {
            const text = Buffer.concat(parts).toString("utf8");
            parts = [];
            socket.onmessage?.(text);
          }
        }
      }
    });
    tcp.on("close", finish);
    tcp.on("error", finish);
    onConnection(socket, req.url ?? "/", parsed);
  });
  return server;
}
