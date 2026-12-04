// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The deployable fetch proxy for the browser port: `POST /__ks_proxy` carries one request in
// the envelope of `src/proxy/envelope.ts` and the Worker performs it. Loopback and private
// targets are refused here; `ALLOW_ORIGIN` narrows the CORS origin from the default "*".

import { handleProxyRequest } from "../../src/proxy/handler.ts";

interface Env {
  /** Access-Control-Allow-Origin for the proxy route; the page that hosts the engine. */
  ALLOW_ORIGIN?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return await handleProxyRequest(request, {
      allowOrigin: env.ALLOW_ORIGIN || "*",
      allowPrivate: false,
    });
  },
};
