// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// A CdpTransport over a MessagePort. CDP frames are strings; a close is the object
// `{ ksClose: { code, reason } }`, sent by either end, since a port has no close event.

import type {
  CdpTransport,
  TransportClose,
  TransportError,
} from "../../../engine/src/cdp/transport.ts";

interface CloseFrame {
  ksClose: { code: number; reason: string };
}

function isCloseFrame(data: unknown): data is CloseFrame {
  if (typeof data !== "object" || data === null || !("ksClose" in data)) return false;
  const close = data.ksClose;
  return (
    typeof close === "object" &&
    close !== null &&
    "code" in close &&
    typeof close.code === "number" &&
    "reason" in close &&
    typeof close.reason === "string"
  );
}

export function messagePortTransport(port: MessagePort): CdpTransport {
  const closeListeners: Array<(close: TransportClose) => void> = [];
  const messageListeners: Array<(data: string | ArrayBuffer) => void> = [];
  const errorListeners: Array<(error: TransportError) => void> = [];
  let closed = false;
  const finish = function (code: number, reason: string, wasClean: boolean): void {
    if (closed) return;
    closed = true;
    port.close();
    // A WebSocket close event is asynchronous; callers may not expect re-entrancy from close().
    queueMicrotask(() => {
      for (const l of closeListeners) l({ code, reason, wasClean });
    });
  };
  // Frames that arrive before the first onMessage listener exists wait here, in order.
  const early: Array<string | ArrayBuffer> = [];
  const deliver = function (data: string | ArrayBuffer): void {
    if (messageListeners.length === 0) early.push(data);
    else for (const l of messageListeners) l(data);
  };
  port.onmessage = (ev: MessageEvent) => {
    const data: unknown = ev.data;
    if (isCloseFrame(data)) finish(data.ksClose.code, data.ksClose.reason, true);
    else if (typeof data === "string" || data instanceof ArrayBuffer) deliver(data);
  };
  // messageerror is per message: an uncloneable frame is dropped and the session carries on.
  return {
    send(text) {
      if (closed) throw new Error("transport is closed");
      port.postMessage(text);
    },
    close(code, reason) {
      if (closed) return;
      const frame: CloseFrame = { ksClose: { code, reason } };
      port.postMessage(frame);
      finish(code, reason, true);
    },
    onMessage(l) {
      messageListeners.push(l);
      for (const data of early.splice(0)) l(data);
    },
    onClose: (l) => void closeListeners.push(l),
    onError: (l) => void errorListeners.push(l),
  };
}
