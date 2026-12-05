// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Host page side: embeds the isolate host document in a credentialless iframe on another site and
// opens ports to it. Each port serves one engine or loader.

import { PORT_MESSAGE } from "./protocol.ts";

export interface IsolateFrame {
  readonly iframe: HTMLIFrameElement;
  /** The isolate host's origin, which is where the page's workers run. */
  readonly origin: string;
  /** A new port to the isolate host; hand it to createRemoteSpawner (it may be transferred). */
  openPort(): MessagePort;
  dispose(): void;
}

/**
 * `src` must be on another site than this page: a different host name, not merely a port or a
 * subdomain. Deployments serve it from their own registrable domain.
 */
export function mountIsolateFrame(src: string, parent: HTMLElement = document.body): IsolateFrame {
  const url = new URL(src, location.href);
  if (url.hostname === location.hostname) {
    throw new Error(`the isolate host must be on another site than ${location.origin}: ${src}`);
  }
  if (!("credentialless" in HTMLIFrameElement.prototype)) {
    throw new Error("this browser has no credentialless iframes, which the isolate host needs");
  }
  // Not `sandbox="allow-scripts"`: an opaque origin is no secure context, so a worker there has no
  // crypto.subtle, which SRI and inserted-script digests need. The frame keeps a real origin.
  const iframe = document.createElement("iframe");
  // Fresh storage and cache partition per load (IndexedDB written by one page is gone for the
  // next), and no credentials on its requests. The other site puts it in its own process.
  iframe.setAttribute("credentialless", "");
  // No allow="cross-origin-isolated": page code gets no SharedArrayBuffer or fine timers.
  iframe.referrerPolicy = "no-referrer";
  iframe.style.display = "none";
  iframe.src = url.href;
  const loaded = new Promise<void>((resolve) => {
    iframe.addEventListener("load", () => resolve(), { once: true });
  });
  parent.append(iframe);
  return {
    iframe,
    origin: url.origin,
    openPort() {
      const { port1, port2 } = new MessageChannel();
      // The port is the capability and goes to this origin alone.
      void loaded.then(() => iframe.contentWindow?.postMessage(PORT_MESSAGE, url.origin, [port2]));
      return port1;
    },
    dispose() {
      iframe.remove();
    },
  };
}
