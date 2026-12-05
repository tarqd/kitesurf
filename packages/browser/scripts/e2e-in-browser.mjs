#!/usr/bin/env node
// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Runs engine e2e files against the in-browser engine: builds, serves the harness, starts the Node
// CDP bridge to Chromium and runs vitest with `cloudflare:test` shimmed to it. Files: --filter
// <substring> (repeatable), --files a,b or --allowlist. Also --shard i/n --include-excluded
// --no-build --no-fixtures --port N --timeout MS --json PATH --write-allowlist

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge } from "../e2e-bridge/bridge.mjs";
import { loadFixturesApp } from "../e2e-bridge/fixtures-app.mjs";
import { startFixturesServer } from "../e2e-bridge/fixtures-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const E2E_DIR = resolve(ROOT, "../engine/test/e2e");
const ALLOWLIST = join(ROOT, "e2e-allowlist.json");
// Files that do not apply to the browser port (e2e-excluded.json): skipped unless named in --files
// or --include-excluded is given.
const EXCLUDED = JSON.parse(readFileSync(join(ROOT, "e2e-excluded.json"), "utf8")).excluded.map(
  ({ pattern }) =>
    new RegExp(
      `^${pattern
        .split("*")
        .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
    ),
);
const isExcluded = (file) => EXCLUDED.some((re) => re.test(file.replace(/\.e2e\.test\.ts$/, "")));

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const filters = args.flatMap((a, i) => (args[i - 1] === "--filter" ? [a] : []));

const all = readdirSync(E2E_DIR).filter((f) => f.endsWith(".e2e.test.ts"));
let files;
if (option("files")) files = option("files").split(",");
else if (flag("allowlist")) files = JSON.parse(readFileSync(ALLOWLIST, "utf8")).files;
else if (filters.length > 0) files = all.filter((f) => filters.some((s) => f.includes(s)));
else {
  console.error("Pass --filter <substring>, --files a,b or --allowlist; the full suite is slow.");
  process.exit(2);
}
files = files.filter((f) => all.includes(f));
if (!option("files") && !flag("include-excluded")) {
  const skipped = files.filter(isExcluded);
  files = files.filter((f) => !isExcluded(f));
  if (skipped.length > 0)
    console.log(`skipping ${skipped.length} excluded files (e2e-excluded.json)`);
}
// --shard i/n runs every n-th file, so n runners on separate ports split a long list.
const [shard, shards] = (option("shard") ?? "0/1").split("/").map(Number);
files = files.filter((_, i) => i % shards === shard);
if (files.length === 0) {
  console.error("No e2e files match.");
  process.exit(2);
}

const port = Number(option("port") ?? process.env.KS_BROWSER_PORT ?? 4651);
const dist = process.env.KS_BROWSER_DIST ?? mkdtempSync(join(tmpdir(), "ks-e2e-dist-"));
const env = { ...process.env, KS_BROWSER_DIST: dist, KS_BROWSER_PORT: String(port) };

const run = (cmd, argv, opts) =>
  new Promise((resolveRun) => {
    const child = spawn(cmd, argv, { stdio: "inherit", ...opts });
    child.on("exit", (code) => resolveRun(code ?? 1));
  });

if (!flag("no-build")) {
  const code = await run("node", [join(ROOT, "scripts/build.mjs")], { env, cwd: ROOT });
  if (code !== 0) process.exit(code);
}

let bridge;
let server;
let fixturesServer;
const cleanup = async () => {
  await bridge?.close().catch(() => undefined);
  server?.kill();
  await fixturesServer?.close().catch(() => undefined);
};
process.on("SIGINT", () => cleanup().finally(() => process.exit(130)));

let exitCode = 0;
try {
  // Fixtures are a real loopback origin; the harness's fetch proxy sends every upstream request
  // there (any host name, as the Workers e2e engine's outbound does), so Cookie, Referer and
  // Sec-Fetch-* reach the app and no CORS headers are added on its behalf.
  fixturesServer = flag("no-fixtures")
    ? undefined
    : await startFixturesServer(await loadFixturesApp(dist));
  server = spawn("node", [join(ROOT, "scripts/serve.mjs")], {
    env: {
      ...env,
      ...(fixturesServer
        ? { KS_PROXY_UPSTREAM_ORIGIN: fixturesServer.origin, KS_PROXY_ALLOW_PRIVATE: "1" }
        : {}),
    },
    cwd: ROOT,
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`http://127.0.0.1:${port}/__health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  bridge = await startBridge({ harnessUrl: `http://127.0.0.1:${port}`, port: port + 3 });
  const report = option("json") ?? join(mkdtempSync(join(tmpdir(), "ks-e2e-")), "report.json");
  const vitestBin = resolve(ROOT, "../engine/node_modules/.bin/vitest");
  await run(
    vitestBin,
    ["run", "--config", join(ROOT, "e2e-bridge/vitest.config.mjs"), "--reporter=json"].concat([
      `--outputFile=${report}`,
    ]),
    {
      cwd: ROOT,
      env: {
        ...env,
        KS_E2E_BRIDGE_URL: bridge.url,
        KS_E2E_FILES: JSON.stringify(files.map((f) => `test/e2e/${f}`)),
        KS_E2E_TEST_TIMEOUT: option("timeout") ?? "60000",
      },
    },
  );
  const results = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")).testResults : [];
  const rows = files.map((f) => {
    const r = results.find((x) => x.name.endsWith(`/${f}`));
    const tests = r?.assertionResults ?? [];
    const count = (s) => tests.filter((t) => t.status === s).length;
    const failures = tests.filter((t) => t.status === "failed");
    const first = (failures[0]?.failureMessages?.[0] ?? r?.message ?? "").split("\n")[0];
    return {
      file: f,
      pass: count("passed"),
      fail: failures.length,
      skip: count("skipped") + count("pending") + count("todo"),
      error: r ? (r.message?.split("\n")[0] ?? "") : "no result",
      first,
    };
  });
  const width = Math.max(...rows.map((r) => r.file.length));
  console.log("\n" + "file".padEnd(width), "pass fail skip  first failure");
  for (const r of rows) {
    const note = (r.first || r.error || "").slice(0, 110);
    console.log(
      r.file.padEnd(width),
      String(r.pass).padStart(4),
      String(r.fail).padStart(4),
      String(r.skip).padStart(4),
      " ",
      note,
    );
  }
  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  console.log(`total: ${sum("pass")} pass, ${sum("fail")} fail, ${sum("skip")} skip`);
  console.log(
    `bridge: ${bridge.stats.connections} connections, ${bridge.stats.pageErrors.length} page errors`,
  );
  const clean = rows.filter((r) => r.pass > 0 && r.fail === 0 && !(r.error && r.pass === 0));
  if (flag("write-allowlist")) {
    const prior = existsSync(ALLOWLIST) ? JSON.parse(readFileSync(ALLOWLIST, "utf8")).files : [];
    const next = new Set(prior.filter((f) => !files.includes(f)));
    for (const r of clean) next.add(r.file);
    writeFileSync(ALLOWLIST, JSON.stringify({ files: [...next].sort() }, null, 2) + "\n");
  }
  if (rows.some((r) => r.fail > 0 || r.pass === 0)) exitCode = 1;
} finally {
  await cleanup();
}
process.exit(exitCode);
