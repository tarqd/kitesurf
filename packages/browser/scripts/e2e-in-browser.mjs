#!/usr/bin/env node
// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Runs engine e2e files against the in-browser engine: builds, serves the harness, starts the Node
// CDP bridge to Chromium and runs vitest with `cloudflare:test` shimmed to it. Files: --filter
// <substring> (repeatable), --files a,b or --allowlist. Also --shard i/n (1-based, as vitest)
// --include-excluded --no-build --no-fixtures --port N --timeout MS --json PATH --write-allowlist

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

// A name in the allow-list or in --files that is not an e2e file is an error. Allow-list "notes"
// map a file to why its pass means less than it looks.
const all = readdirSync(E2E_DIR).filter((f) => f.endsWith(".e2e.test.ts"));
const readAllowlist = () => JSON.parse(readFileSync(ALLOWLIST, "utf8"));
const unknown = (names) => names.filter((f) => !all.includes(f));
let files;
if (option("files"))
  files = option("files")
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
else if (flag("allowlist")) files = readAllowlist().files;
else if (filters.length > 0) files = all.filter((f) => filters.some((s) => f.includes(s)));
else {
  console.error("Pass --filter <substring>, --files a,b or --allowlist; the full suite is slow.");
  process.exit(2);
}
const missing = unknown(files);
if (missing.length > 0) {
  console.error(`Not e2e files in ${E2E_DIR}: ${missing.join(", ")}`);
  process.exit(2);
}
if (!option("files") && !flag("include-excluded")) {
  const skipped = files.filter(isExcluded);
  files = files.filter((f) => !isExcluded(f));
  if (skipped.length > 0)
    console.log(`skipping ${skipped.length} excluded files (e2e-excluded.json)`);
}
if (files.length === 0) {
  console.error("No e2e files match.");
  process.exit(2);
}
// --shard i/n (1-based, as vitest) runs every n-th file from the i-th, so n runners split a list.
const shardMatch = /^(\d+)\/(\d+)$/.exec(option("shard") ?? "1/1");
const [shard, shards] = (shardMatch ?? []).slice(1).map(Number);
if (!shardMatch || shards < 1 || shard < 1 || shard > shards) {
  console.error(`Invalid --shard ${option("shard")}: expected i/n with 1 <= i <= n, e.g. 1/2.`);
  process.exit(2);
}
files = files.filter((_, i) => i % shards === shard - 1);
if (files.length === 0) {
  console.log(`Shard ${shard}/${shards} has no files; nothing to run.`);
  process.exit(0);
}

// By default every port is ephemeral. --port N (or KS_BROWSER_PORT) takes N for the host, N+1 for
// the isolate host, N+2 for the fixtures origin and N+3 for the CDP bridge: space runs 4 apart.
// The harness is the child that printed its own `[browser-harness] ready` line, never whatever
// answers on a port.
const portOption = option("port") ?? process.env.KS_BROWSER_PORT;
const port = Number(portOption ?? 0);
if (!Number.isInteger(port) || port < 0 || port > 65532) {
  console.error(`Invalid port ${portOption}: the run needs port..port+3 to be valid.`);
  process.exit(2);
}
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
let cleaning;
const cleanup = () => {
  cleaning ??= (async () => {
    await bridge?.close().catch(() => undefined);
    server?.kill();
    await fixturesServer?.close().catch(() => undefined);
  })();
  return cleaning;
};
// The serve child must not outlive the runner on any exit path.
process.on("exit", () => server?.kill());
process.on("SIGINT", () => cleanup().finally(() => process.exit(130)));
process.on("SIGTERM", () => cleanup().finally(() => process.exit(143)));
const crash = (error) => {
  console.error(error);
  cleanup().finally(() => process.exit(1));
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

// Starts serve.mjs and resolves with the ports from its own `[browser-harness] ready {...}` line,
// so what the runner talks to is this child and not another server that holds the port. Rejects
// if the child exits first, which is what a port collision looks like.
const READY = /\[browser-harness\] ready (\{.*\})/;
const startServe = (serveEnv) =>
  new Promise((resolveStart, reject) => {
    const child = spawn("node", [join(ROOT, "scripts/serve.mjs")], {
      env: serveEnv,
      cwd: ROOT,
      stdio: ["ignore", "pipe", "inherit"],
    });
    server = child;
    let out = "";
    let ready = false;
    const timer = setTimeout(() => reject(new Error("serve.mjs not ready after 30s")), 30_000);
    child.stdout.on("data", (chunk) => {
      if (ready) return;
      out += chunk;
      const match = READY.exec(out);
      if (!match) return;
      ready = true;
      clearTimeout(timer);
      resolveStart(JSON.parse(match[1]));
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (!ready) reject(new Error(`serve.mjs exited (${code ?? signal}) before it was ready`));
    });
  });

// Adds the clean files of this run to the allow-list. A page error or an unhandled rejection
// leaves files looking clean and cannot be pinned on one, so any problem at all writes nothing.
function writeAllowlist(rows, ran, allowlist, problems) {
  if (problems.length > 0) {
    console.error("not writing the allow-list: the run had problems; rerun the clean files alone");
    return;
  }
  const next = new Set(allowlist.files.filter((f) => !ran.includes(f)));
  for (const r of rows) if (r.clean) next.add(r.file);
  const out = { files: [...next].sort(), ...(allowlist.notes ? { notes: allowlist.notes } : {}) };
  writeFileSync(ALLOWLIST, JSON.stringify(out, null, 2) + "\n");
}

let exitCode = 0;
try {
  const report = option("json") ?? join(mkdtempSync(join(tmpdir(), "ks-e2e-")), "report.json");
  // A report from an earlier run must never be read as this run's.
  rmSync(report, { force: true });
  // Fixtures are a real loopback origin; the harness's fetch proxy sends every upstream request
  // there (any host name, as the Workers e2e engine's outbound does), so Cookie, Referer and
  // Sec-Fetch-* reach the app and no CORS headers are added on its behalf.
  fixturesServer = flag("no-fixtures")
    ? undefined
    : await startFixturesServer(await loadFixturesApp(dist));
  const ports = await startServe({
    ...env,
    ...(fixturesServer
      ? { KS_PROXY_UPSTREAM_ORIGIN: fixturesServer.origin, KS_PROXY_ALLOW_PRIVATE: "1" }
      : {}),
  });
  let serveExited = false;
  server.once("exit", () => (serveExited = true));
  bridge = await startBridge({
    harnessUrl: `http://127.0.0.1:${ports.host}`,
    port: port === 0 ? 0 : port + 3,
  });
  const vitestBin = resolve(ROOT, "../engine/node_modules/.bin/vitest");
  const vitestCode = await run(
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
  const json = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : undefined;
  const results = json?.testResults ?? [];
  const rows = files.map((f) => {
    const r = results.find((x) => x.name.endsWith(`/${f}`));
    const tests = r?.assertionResults ?? [];
    const count = (s) => tests.filter((t) => t.status === s).length;
    const failures = tests.filter((t) => t.status === "failed");
    const first = (failures[0]?.failureMessages?.[0] ?? r?.message ?? "").split("\n")[0];
    const row = {
      file: f,
      pass: count("passed"),
      fail: failures.length,
      skip: count("skipped") + count("pending") + count("todo"),
      error: r ? (r.message?.split("\n")[0] ?? "") : "no result",
      first,
      // A file-level failure vitest reports outside its tests (an afterAll that throws, a failed
      // import) leaves no failed test; a missing result is a failure too.
      broken: !r || r.status === "failed" || Boolean(r.message),
    };
    return { ...row, clean: row.pass > 0 && row.fail === 0 && !row.broken };
  });
  const allowlist = existsSync(ALLOWLIST) ? readAllowlist() : { files: [] };
  const notes = allowlist.notes ?? {};
  const width = Math.max(...rows.map((r) => r.file.length));
  console.log("\n" + "file".padEnd(width), "pass fail skip  first failure");
  for (const r of rows) {
    const note = (r.first || r.error || notes[r.file] || "").slice(0, 110);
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
  // An unhandled rejection leaves every file "passed" and only the report's success false.
  const problems = [];
  if (vitestCode !== 0) problems.push(`vitest exited ${vitestCode}`);
  if (!json) problems.push(`vitest wrote no report at ${report}`);
  else if (json.success === false) problems.push("vitest report has success: false");
  if (bridge.stats.pageErrors.length > 0) {
    problems.push(`${bridge.stats.pageErrors.length} page errors: ${bridge.stats.pageErrors[0]}`);
  }
  if (serveExited) problems.push("serve.mjs exited during the run");
  for (const r of rows.filter((r) => r.broken || r.fail > 0 || r.pass === 0)) {
    problems.push(`${r.file}: ${r.error || r.first || "no passing tests"}`);
  }
  // An unhandled rejection or a page error leaves files looking clean and cannot be pinned on one
  // of them, so any problem at all keeps the run from writing the allow-list.
  if (flag("write-allowlist")) writeAllowlist(rows, files, allowlist, problems);
  if (problems.length > 0) {
    console.error(`FAILED:\n  ${problems.join("\n  ")}`);
    exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  exitCode = 1;
} finally {
  await cleanup();
}
process.exit(exitCode);
