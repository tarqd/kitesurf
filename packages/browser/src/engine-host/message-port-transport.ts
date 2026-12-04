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
  return typeof data === "object" && data !== null && "ksClose" in data;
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
    for (const l of closeListeners) l({ code, reason, wasClean });
  };
  port.onmessage = (ev: MessageEvent) => {
    const data: unknown = ev.data;
    if (isCloseFrame(data)) finish(data.ksClose.code, data.ksClose.reason, true);
    else if (typeof data === "string" || data instanceof ArrayBuffer) {
      for (const l of messageListeners) l(data);
    }
  };
  port.addEventListener("messageerror", () => {
    for (const l of errorListeners) {
      l({ type: "messageerror", message: "message could not be cloned" });
    }
  });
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
    onMessage: (l) => void messageListeners.push(l),
    onClose: (l) => void closeListeners.push(l),
    onError: (l) => void errorListeners.push(l),
  };
}
