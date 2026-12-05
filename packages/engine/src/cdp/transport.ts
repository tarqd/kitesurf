// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The seam between a ClientConnection and whatever carries its CDP messages: a WebSocket in a
// Worker, a MessagePort in a browser. Each on* adds a listener, and a transport may hold several.
// ClientConnection.start() adds its own. A close listener may run asynchronously, as a WebSocket
// close event does.

/** A close the peer or the transport reported. */
export interface TransportClose {
  code: number;
  reason: string;
  wasClean: boolean;
}

/** A transport error. The fields mirror the ErrorEvent a WebSocket raises; all are optional. */
export interface TransportError {
  type?: string;
  message?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  error?: { name?: string; message?: string; stack?: string };
}

export interface CdpTransport {
  /** Sends one text frame. Throws when the transport cannot send; the caller counts the failure. */
  send(text: string): void;
  /** Starts a close. The close listener fires when the peer has answered or the transport ends. */
  close(code: number, reason: string): void;
  /** A client frame. Binary frames arrive as an ArrayBuffer and are decoded as UTF-8. */
  onMessage(listener: (data: string | ArrayBuffer) => void): void;
  onClose(listener: (close: TransportClose) => void): void;
  onError(listener: (error: TransportError) => void): void;
}

/** Adapts an accepted server-side WebSocket. Behaviour is the socket's own, event for event. */
export function webSocketTransport(server: WebSocket): CdpTransport {
  return {
    send: (text) => server.send(text),
    close: (code, reason) => server.close(code, reason),
    onMessage: (listener) =>
      server.addEventListener("message", (ev) =>
        listener((ev as MessageEvent).data as string | ArrayBuffer),
      ),
    onClose: (listener) =>
      server.addEventListener("close", (ev) => {
        const c = ev as CloseEvent;
        listener({
          code: c.code ?? 0,
          reason: c.reason,
          wasClean: Boolean(c.wasClean),
        });
      }),
    // workerd's error event carries an `error` the DOM ErrorEvent type does not declare.
    onError: (listener) =>
      server.addEventListener("error", (ev) => listener(ev as Event & TransportError)),
  };
}
