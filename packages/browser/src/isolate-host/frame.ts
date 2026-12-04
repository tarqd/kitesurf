// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Host page side: embeds the isolate host document in a sandboxed iframe (opaque origin) and
// opens ports to it. Each port serves one engine or loader.

import { PORT_MESSAGE } from "./protocol.ts";

export interface IsolateFrame {
  readonly iframe: HTMLIFrameElement;
  /** A new port to the isolate host; hand it to createRemoteSpawner (it may be transferred). */
  openPort(): MessagePort;
  dispose(): void;
}

export function mountIsolateFrame(src: string, parent: HTMLElement = document.body): IsolateFrame {
  const iframe = document.createElement("iframe");
  // No allow-same-origin: the document gets an opaque origin, so it shares no storage with us.
  iframe.setAttribute("sandbox", "allow-scripts");
  // SharedArrayBuffer in a cross-origin frame needs the isolation policy delegated.
  iframe.setAttribute("allow", "cross-origin-isolated");
  iframe.style.display = "none";
  iframe.src = src;
  const loaded = new Promise<void>((resolve) => {
    iframe.addEventListener("load", () => resolve(), { once: true });
  });
  parent.append(iframe);
  return {
    iframe,
    openPort() {
      const { port1, port2 } = new MessageChannel();
      // The frame's origin is opaque, so the target origin can only be "*"; the port is the
      // capability and goes to this frame alone.
      void loaded.then(() => iframe.contentWindow?.postMessage(PORT_MESSAGE, "*", [port2]));
      return port1;
    },
    dispose() {
      iframe.remove();
    },
  };
}
