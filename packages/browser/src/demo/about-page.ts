// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// about:kiteloop, the demo's start page. The engine renders it like any other page, so it is
// also the first thing the engine shows; its links navigate inside the engine.

export const ABOUT_URL = "about:kiteloop";

export const ABOUT_HTML = `<!doctype html>
<html lang="en">
<title>About Kiteloop</title>
<style>
  :root { --accent: #f38020; --ink: #1d232b; --muted: #5a6470; --card: #ffffff; }
  body { margin: 0; font: 16px/1.6 system-ui, sans-serif; color: var(--ink);
         background: linear-gradient(160deg, #fff7ef 0%, #fdf0f4 50%, #eef4ff 100%); }
  main { max-width: 760px; margin: 0 auto; padding: 40px 24px 56px; }
  .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 13px;
           font-weight: 600; color: var(--accent); background: #fde6d2; }
  h1 { font-size: 40px; line-height: 1.15; margin: 12px 0 12px; letter-spacing: -0.02em; }
  h1 span { color: var(--accent); }
  .lede { font-size: 19px; color: var(--muted); margin: 0 0 32px; }
  h2 { font-size: 20px; margin: 36px 0 12px; }
  .steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; }
  .step { padding: 16px 18px; border-radius: 14px; background: var(--card);
          box-shadow: 0 1px 2px rgb(0 0 0 / 0.06), 0 6px 18px rgb(0 0 0 / 0.06); }
  .step b { display: block; margin-bottom: 4px; }
  .step .n { display: inline-block; width: 24px; height: 24px; margin-bottom: 8px;
             border-radius: 50%; background: var(--accent); color: white; font-size: 13px;
             font-weight: 700; line-height: 24px; text-align: center; }
  .step p { margin: 0; font-size: 14px; color: var(--muted); }
  .try { display: flex; flex-wrap: wrap; gap: 10px; }
  .try a { padding: 8px 14px; border-radius: 10px; background: var(--card); color: var(--ink);
           text-decoration: none; font-weight: 500; box-shadow: 0 1px 3px rgb(0 0 0 / 0.1); }
  .try a:hover { background: #fde6d2; }
  ul { padding-left: 20px; color: var(--muted); }
  li { margin: 4px 0; }
  code { font: 14px ui-monospace, monospace; padding: 1px 5px; border-radius: 4px;
         background: rgb(0 0 0 / 0.06); }
  a { color: #c25e00; }
  footer { margin-top: 40px; font-size: 14px; color: var(--muted); }
</style>
<main>
  <span class="badge">about:kiteloop</span>
  <h1>This is <span>Kiteloop</span>.<br>Kitesurf, in your browser.</h1>
  <p class="lede">
    <b>Kitesurf</b> is an experimental browser engine built to run on Cloudflare Workers.
    Kiteloop brings it into this tab: the engine is compiled to WebAssembly and runs right
    here, parsing, styling, laying out and painting this page and every page you open. What
    you see is a stream of frames it paints onto a canvas.
  </p>

  <h2>How it works</h2>
  <div class="steps">
    <div class="step"><span class="n">1</span><b>The engine</b>
      <p>Kitesurf is built on Blitz: html5ever parses, Stylo (Firefox's CSS engine) styles,
      Taffy lays out, Parley shapes text and vello paints, all of it
      written in Rust.</p></div>
    <div class="step"><span class="n">2</span><b>In your tab</b>
      <p>Kiteloop runs the same engine in a Web Worker. Each page's JavaScript runs in its own
      worker too, behind a DOM the engine provides.</p></div>
    <div class="step"><span class="n">3</span><b>Frames and input</b>
      <p>The window you are looking at speaks the Chrome DevTools Protocol to the engine: it
      receives painted frames and sends back your clicks, scrolls, taps and keys.</p></div>
    <div class="step"><span class="n">4</span><b>The network</b>
      <p>A web page can't fetch other sites directly, so the engine's requests go through a
      small proxy on this site. It reaches public addresses only and is rate limited.</p></div>
  </div>

  <h2>Try it</h2>
  <div class="try">
    <a href="https://news.ycombinator.com/">Hacker News</a>
    <a href="https://lobste.rs/">Lobsters</a>
    <a href="https://www.rust-lang.org/">rust-lang.org</a>
    <a href="https://todomvc.com/examples/react/dist/">TodoMVC in React</a>
    <a href="https://example.com/">example.com</a>
  </div>
  <p>Or type any address above, or press <code>&lt;/&gt;</code> to render HTML of your own.</p>

  <h2>What to expect</h2>
  <ul>
    <li>It is a proof of concept. Plenty of sites render well; some don't, and a few fail to
      load, for example ones that need circular module imports or block automated traffic.</li>
    <li>No WebGL, video, audio or WebSockets, and pages render at standard resolution.</li>
    <li>Sites see requests from this proxy, not from your browser, so you are never signed in.</li>
  </ul>

  <footer>
    Kitesurf is open source. Kiteloop's code is at
    <a href="https://github.com/tarqd/kitesurf">github.com/tarqd/kitesurf</a>.
  </footer>
</main>
</html>`;
