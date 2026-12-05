// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// A CdpTransport over a MessagePort. CDP frames are strings; a close is the object
// `{ ksClose: { code, reason } }`, sent by either end. The port `close` event, where supported,
// covers a peer that vanished without sending one.

import type { CdpTransport, TransportClose } from "../../../engine/src/cdp/transport.ts";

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
  let closed = false;
  // Set once the transport has ended; fired after every frame that arrived before the close.
  let closeInfo: TransportClose | null = null;
  let closeFired = false;
  // Frames that arrive before the first onMessage listener exists wait here, in order.
  const early: Array<string | ArrayBuffer> = [];
  const fireClose = function (): void {
    if (closeInfo === null || closeFired || closeListeners.length === 0) return;
    // Queued frames precede the close; with no message listener they are still waiting.
    if (early.length > 0 && messageListeners.length === 0) return;
    closeFired = true;
    const info = closeInfo;
    // A WebSocket close event is asynchronous; callers may not expect re-entrancy from close().
    queueMicrotask(() => {
      for (const l of closeListeners) l(info);
    });
  };
  const finish = function (code: number, reason: string, wasClean: boolean): void {
    if (closed) return;
    closed = true;
    port.close();
    closeInfo = { code, reason, wasClean };
    fireClose();
  };
  const deliver = function (data: string | ArrayBuffer): void {
    if (messageListeners.length === 0) early.push(data);
    else for (const l of messageListeners) l(data);
  };
  port.onmessage = (ev: MessageEvent) => {
    const data: unknown = ev.data;
    if (isCloseFrame(data)) finish(data.ksClose.code, data.ksClose.reason, true);
    else if (typeof data === "string" || data instanceof ArrayBuffer) deliver(data);
  };
  // messageerror is per message: an uncloneable frame is dropped and the session carries on, so
  // it is not reported as a transport error (ClientConnection ends the session on those).
  port.addEventListener("messageerror", () => {
    console.warn("kitesurf: dropped an undeserializable CDP frame on the MessagePort");
  });
  // The HTML spec fires `close` when the peer goes away (Chromium 158 does not yet), so a
  // vanished host page ends the session instead of leaving it open with nobody to talk to.
  port.addEventListener("close", () => finish(1006, "message port closed", false));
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
      fireClose();
    },
    onClose(l) {
      closeListeners.push(l);
      fireClose();
    },
    // A port has no transport-level error event beyond messageerror, handled above.
    onError: () => {},
  };
}
