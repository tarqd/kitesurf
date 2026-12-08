// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test as base, type Page } from "@playwright/test";

interface ViewerApi {
  stats: { frames: number; lastFrameAt: number };
  closedReason: string | undefined;
  targetId: string;
  load(input: string): Promise<void>;
  evaluate(expression: string): Promise<unknown>;
  resize(width: number, height: number): Promise<void>;
  setPixelRatio(ratio: number): Promise<void>;
  page(method: string, params?: object): Promise<Record<string, any>>;
  client: { send(method: string, params?: object): Promise<Record<string, any>> };
}

// A page that opens the viewer and, after the test, asserts the page and its worker stayed quiet.
const test = base.extend<{ viewer: Page }>({
  viewer: async ({ page }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("/viewer.html?format=png");
    // A startup failure shows in the status line at once; do not wait out the timeout on it.
    await expect
      .poll(
        async () => {
          const text = (await page.locator("#status").textContent()) ?? "";
          if (/^(error|closed)/.test(text)) throw new Error(`viewer startup: ${text}`);
          return text;
        },
        { timeout: 60_000 },
      )
      .toBe("ready");
    await use(page);
    const workerErrors = await page.evaluate(
      () => Reflect.get(window, "ksWorkerErrors") as string[],
    );
    expect(workerErrors).toEqual([]);
    expect(errors).toEqual([]);
  },
});

const BLUE = [51, 102, 204];

function api<T>(page: Page, fn: (v: ViewerApi) => Promise<T> | T): Promise<T> {
  return page.evaluate(`(${fn.toString()})(window.ksViewer)`) as Promise<T>;
}

async function load(page: Page, html: string): Promise<void> {
  await page.evaluate((h) => (Reflect.get(window, "ksViewer") as ViewerApi).load(h), html);
}

async function evaluate(page: Page, expression: string): Promise<unknown> {
  return await page.evaluate(
    (e) => (Reflect.get(window, "ksViewer") as ViewerApi).evaluate(e),
    expression,
  );
}

function pixel(page: Page, x: number, y: number): Promise<number[]> {
  return page.evaluate(
    ([px, py]) =>
      Array.from(
        (document.getElementById("screen") as HTMLCanvasElement)
          .getContext("2d")!
          .getImageData(px, py, 1, 1).data,
      ),
    [x, y],
  );
}

// Polls the canvas pixel until it is close to rgb; returns the elapsed ms.
const TOLERANCE = 12;
async function close(page: Page, x: number, y: number, rgb: number[]): Promise<number> {
  const t0 = Date.now();
  await expect
    .poll(
      async () => {
        const px = await pixel(page, x, y);
        return rgb.every((v, i) => Math.abs(px[i]! - v) < TOLERANCE);
      },
      { timeout: 20_000, intervals: [10, 10, 25, 25, 50] },
    )
    .toBe(true);
  return Date.now() - t0;
}

// Dispatches a synthetic event on the canvas; returns whether its default action was left alone.
function fire(page: Page, make: string): Promise<boolean> {
  return page.evaluate(
    `document.getElementById("screen").dispatchEvent(${make})`,
  ) as Promise<boolean>;
}

const LOG = `<script>window.log=[]</script>`;

test.describe("viewer canvas shows the page live and forwards input", () => {
  test.setTimeout(120_000);

  test("clicking a button on the canvas changes the page background", async ({ viewer: page }) => {
    await load(
      page,
      `<body style="margin:0;background:#3366cc">
        <button id="btn" style="position:absolute;left:100px;top:100px;width:200px;height:100px"
          onclick="document.body.style.background='#00aa00'">go</button>`,
    );
    await close(page, 600, 400, BLUE);
    const t0 = Date.now();
    await page.locator("#screen").click({ position: { x: 200, y: 150 } });
    const ms = await close(page, 600, 400, [0, 170, 0]);
    console.log(`timing: click to updated canvas pixel ${Date.now() - t0}ms (poll ${ms}ms)`);
    expect(await evaluate(page, "document.body.style.background")).toContain("rgb(0, 170, 0)");
  });

  test("typing on the canvas fills an input", async ({ viewer: page }) => {
    await load(
      page,
      `<body style="margin:0;background:#3366cc"><input id="f" style="position:absolute;left:50px;top:50px;width:300px;height:40px">`,
    );
    await close(page, 700, 500, BLUE);
    await page.locator("#screen").click({ position: { x: 100, y: 70 } });
    await page.keyboard.type("Hello kite", { delay: 5 });
    await expect
      .poll(() => evaluate(page, "document.getElementById('f').value"))
      .toBe("Hello kite");
    await page.keyboard.press("Backspace");
    await expect.poll(() => evaluate(page, "document.getElementById('f').value")).toBe("Hello kit");
    // The typed text is drawn: some pixel inside the field is no longer the field background.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const g = (document.getElementById("screen") as HTMLCanvasElement).getContext("2d")!;
          const d = g.getImageData(55, 55, 120, 30).data;
          for (let i = 0; i < d.length; i += 4) if (d[i]! < 100 && d[i + 1]! < 100) return true;
          return false;
        }),
      )
      .toBe(true);
  });

  test("streams frames and reports the rate", async ({ viewer: page }) => {
    await load(
      page,
      `<body style="margin:0"><div id="d" style="width:100px;height:100px;background:#f00"></div>
       <script>let n=0;setInterval(()=>{document.getElementById('d').style.background=
         'rgb('+((n++*40)%256)+',0,0)'},20)</script>`,
    );
    await page.waitForTimeout(500);
    const a = await api(page, (v) => v.stats.frames);
    await page.waitForTimeout(2000);
    const b = await api(page, (v) => v.stats.frames);
    console.log(`timing: ${((b - a) / 2).toFixed(1)} frames/s while the page animates`);
    expect(b).toBeGreaterThan(a);
  });

  test("a release outside the canvas still reaches the page", async ({ viewer: page }) => {
    await load(
      page,
      `<body style="margin:0;height:100vh;background:#3366cc"
        onmousedown="log.push('down')" onmouseup="log.push('up')">${LOG}`,
    );
    await close(page, 600, 400, BLUE);
    const box = (await page.locator("#screen").boundingBox())!;
    await page.mouse.move(box.x + 100, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x + 100, box.y + box.height + 50, { steps: 5 });
    await page.mouse.up();
    await page.mouse.move(box.x + 200, box.y + 200, { steps: 5 });
    await expect.poll(() => evaluate(page, "log.join()")).toBe("down,up");
  });

  test("a window blur releases a held button and key", async ({ viewer: page }) => {
    await load(
      page,
      `<body style="margin:0;height:100vh;background:#3366cc" onmouseup="log.push('up')"
        onkeyup="log.push('keyup:'+event.key)">${LOG}`,
    );
    await close(page, 600, 400, BLUE);
    const box = (await page.locator("#screen").boundingBox())!;
    await page.mouse.move(box.x + 100, box.y + 100);
    await page.mouse.down();
    await page.keyboard.down("a");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect.poll(() => evaluate(page, "log.join()")).toBe("up,keyup:a");
    await page.mouse.up();
  });

  test("a double click fires dblclick", async ({ viewer: page }) => {
    await load(
      page,
      `<body style="margin:0;background:#3366cc"><button style="position:absolute;left:100px;top:100px;width:200px;height:100px"
        ondblclick="log.push('dbl')" onclick="log.push('click')">go</button>${LOG}`,
    );
    await close(page, 600, 400, BLUE);
    await page.locator("#screen").dblclick({ position: { x: 200, y: 150 } });
    await expect.poll(() => evaluate(page, "log.join()")).toBe("click,click,dbl");
  });

  test("the wheel scrolls the page, in pixels, lines and pages", async ({ viewer: page }) => {
    await load(page, `<body style="margin:0;height:5000px;background:#3366cc">`);
    await close(page, 600, 400, BLUE);
    const box = (await page.locator("#screen").boundingBox())!;
    const at = `clientX: ${box.x + 300}, clientY: ${box.y + 300}, cancelable: true`;
    await page.mouse.move(box.x + 300, box.y + 300);
    await page.mouse.wheel(0, 100);
    await expect.poll(() => evaluate(page, "scrollY")).toBeGreaterThan(0);
    // The engine decides how far a pixel of wheel delta scrolls; lines and pages are in its units.
    const perPixel = ((await evaluate(page, "scrollY")) as number) / 100;
    const before = (await evaluate(page, "scrollY")) as number;
    await fire(page, `new WheelEvent("wheel", { deltaY: 2, deltaMode: 1, ${at} })`);
    await expect.poll(() => evaluate(page, "scrollY")).toBe(before + 80 * perPixel);
    await fire(page, `new WheelEvent("wheel", { deltaY: 1, deltaMode: 2, ${at} })`);
    await expect.poll(() => evaluate(page, "scrollY")).toBe(before + (80 + 600) * perPixel);
  });

  test("touch scrolls with a drag, keeps going after a fling and clicks on a tap", async ({
    viewer: page,
  }) => {
    await load(
      page,
      `<body style="margin:0;height:5000px;background:#3366cc"><button style="position:absolute;left:100px;top:100px;width:200px;height:100px"
        onclick="log.push('tap')">go</button>${LOG}`,
    );
    await close(page, 600, 400, BLUE);
    const box = (await page.locator("#screen").boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: type === "touchEnd" ? [] : [{ x: box.x + x, y: box.y + y }],
      });

    await touch("touchStart", 200, 150);
    await touch("touchEnd");
    await expect.poll(() => evaluate(page, "log.join()")).toBe("tap");

    // A drag that rests before lifting scrolls by its own length and no further.
    await touch("touchStart", 400, 500);
    for (let y = 480; y >= 300; y -= 20) await touch("touchMove", 400, y);
    await page.waitForTimeout(300);
    await touch("touchEnd");
    await expect.poll(() => evaluate(page, "scrollY")).toBeGreaterThan(0);
    await page.waitForTimeout(500);
    const dragged = (await evaluate(page, "scrollY")) as number;
    const perPixel = dragged / 200;
    expect(perPixel).toBeGreaterThan(0);

    // A quick flick carries on after the finger is gone.
    await touch("touchStart", 400, 500);
    for (let y = 440; y >= 380; y -= 30) await touch("touchMove", 400, y);
    await touch("touchEnd");
    await expect
      .poll(() => evaluate(page, "scrollY"), { timeout: 5_000 })
      .toBeGreaterThan(dragged + 120 * perPixel);
    expect(await evaluate(page, "log.join()")).toBe("tap");
  });

  test("a tap on a text field opens the keyboard, and typing on it reaches the page", async ({
    viewer: page,
  }) => {
    await load(
      page,
      `<body style="margin:0;background:#3366cc"><input id="f" style="position:absolute;left:100px;top:100px;width:300px;height:60px"
        onkeydown="log.push(event.key)"><p style="position:absolute;left:100px;top:300px">text</p>${LOG}`,
    );
    await close(page, 600, 400, BLUE);
    const box = (await page.locator("#screen").boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const tap = async (x: number, y: number) => {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: box.x + x, y: box.y + y }],
      });
      await page.waitForTimeout(150);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    const typingField = () =>
      page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");

    await tap(200, 130);
    await expect.poll(typingField).toBe("Typing into the page");
    await expect.poll(() => evaluate(page, "document.activeElement?.id")).toBe("f");
    await page.keyboard.insertText("hellp");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText("o wörld 🪁");
    await expect.poll(() => evaluate(page, "f.value")).toBe("hello wörld 🪁");
    // An Android keyboard composes each word, revising it before it commits.
    for (const text of [" ki", " kit", " kite"]) {
      await cdp.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    }
    await cdp.send("Input.insertText", { text: " kites" });
    await expect.poll(() => evaluate(page, "f.value")).toBe("hello wörld 🪁 kites");
    await page.keyboard.press("Enter");
    await expect.poll(() => evaluate(page, "log.join()")).toBe("Backspace,Enter");

    await tap(150, 320);
    await expect.poll(typingField).toBe("");
  });

  test("a click lands where the content box says, through a scaled border", async ({
    viewer: page,
  }) => {
    await load(
      page,
      `<body style="margin:0;background:#3366cc"><div style="width:3px;height:3px;background:#f00"
        onclick="log.push('hit')"></div>${LOG}`,
    );
    await close(page, 600, 400, BLUE);
    // The canvas shows at half size inside a 1 px border: client 0.75 in is page 1.5.
    await page.evaluate(() => {
      document.getElementById("screen")!.style.width = "400px";
    });
    const box = (await page.locator("#screen").boundingBox())!;
    await page.mouse.click(box.x + 1 + 0.75, box.y + 1 + 0.75);
    await expect.poll(() => evaluate(page, "log.join()")).toBe("hit");
  });

  test("a pasted text reaches the focused field, and Ctrl+V is left to the browser", async ({
    viewer: page,
  }) => {
    await load(
      page,
      `<body style="margin:0;background:#3366cc"><input id="f" style="width:300px;height:40px"
        onkeydown="log.push('down:'+event.key)" onkeyup="log.push('up:'+event.key)">${LOG}`,
    );
    await close(page, 600, 400, BLUE);
    await page.locator("#screen").click({ position: { x: 100, y: 20 } });
    await page.evaluate(`document.getElementById("screen").dispatchEvent(
      Object.assign(new ClipboardEvent("paste", { clipboardData: new DataTransfer(), cancelable: true }),
        {}))`);
    // A DataTransfer built in script is writable and empty by default; fill it.
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData("text/plain", "pasted!");
      document
        .getElementById("screen")!
        .dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, cancelable: true }));
    });
    await expect.poll(() => evaluate(page, "document.getElementById('f').value")).toBe("pasted!");
    // Neither the chord nor its release is forwarded, and the browser keeps Shift+Insert too.
    const chord = (type: string, init: string): string =>
      `new KeyboardEvent("${type}", { ${init}, bubbles: true, cancelable: true })`;
    expect(await fire(page, chord("keydown", 'key: "v", code: "KeyV", ctrlKey: true'))).toBe(true);
    expect(await fire(page, chord("keyup", 'key: "v", code: "KeyV"'))).toBe(true);
    expect(
      await fire(page, chord("keydown", 'key: "Insert", code: "Insert", shiftKey: true')),
    ).toBe(true);
    expect(await fire(page, chord("keyup", 'key: "Insert", code: "Insert"'))).toBe(true);
    await page.waitForTimeout(200);
    expect(await evaluate(page, "log.join()")).toBe("");
  });

  test("AltGr and astral characters are typed", async ({ viewer: page }) => {
    await load(
      page,
      `<body style="margin:0;background:#3366cc"><input id="f" style="width:300px;height:40px">`,
    );
    await close(page, 600, 400, BLUE);
    await page.locator("#screen").click({ position: { x: 100, y: 20 } });
    const key = (init: string): string =>
      `new KeyboardEvent("keydown", { ${init}, bubbles: true, cancelable: true })`;
    // AltGr arrives as Ctrl+Alt; the astral letter is two UTF-16 units.
    await fire(page, key('key: "@", code: "KeyQ", ctrlKey: true, altKey: true'));
    await fire(page, key('key: "\\u{1D4B3}", code: "KeyX"'));
    await expect
      .poll(() => evaluate(page, "document.getElementById('f').value"))
      .toBe("@\u{1D4B3}");
  });

  test("Tab goes to the page, and Escape then Tab leaves the canvas", async ({ viewer: page }) => {
    await load(
      page,
      `<body style="margin:0;background:#3366cc"><input id="f" style="width:300px;height:40px"
        onkeydown="log.push(event.key)">${LOG}`,
    );
    await close(page, 600, 400, BLUE);
    await page.locator("#screen").click({ position: { x: 100, y: 20 } });
    const key = (init: string): string =>
      `new KeyboardEvent("keydown", { ${init}, bubbles: true, cancelable: true })`;
    expect(await fire(page, key('key: "Tab", code: "Tab"'))).toBe(false);
    expect(await fire(page, key('key: "Escape", code: "Escape"'))).toBe(false);
    expect(await fire(page, key('key: "Tab", code: "Tab"'))).toBe(true);
    expect(await fire(page, key('key: "Tab", code: "Tab", ctrlKey: true'))).toBe(true);
    await expect.poll(() => evaluate(page, "log.join()")).toBe("Tab,Escape");
  });

  test("middle, back and forward buttons are not the viewer's own", async ({ viewer: page }) => {
    for (const button of [1, 3, 4]) {
      const down = await fire(
        page,
        `new PointerEvent("pointerdown", { button: ${button}, buttons: ${1 << button}, cancelable: true })`,
      );
      const up = await fire(
        page,
        `new PointerEvent("pointerup", { button: ${button}, cancelable: true })`,
      );
      expect([button, down, up]).toEqual([button, false, false]);
    }
    expect(
      await fire(
        page,
        `new PointerEvent("pointerdown", { button: 0, buttons: 1, cancelable: true })`,
      ),
    ).toBe(true);
    await fire(page, `new PointerEvent("pointerup", { button: 0, cancelable: true })`);
  });

  test("a resize restarts the screencast at the new size and input follows", async ({
    viewer: page,
  }) => {
    await load(
      page,
      `<body style="margin:0;background:#3366cc"><button style="position:absolute;left:300px;top:100px;width:100px;height:100px"
        onclick="log.push('hit')">go</button>${LOG}`,
    );
    await close(page, 700, 500, BLUE);
    await api(page, (v) => v.resize(500, 300));
    await expect.poll(() => evaluate(page, "innerWidth+'x'+innerHeight")).toBe("500x300");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const c = document.getElementById("screen") as HTMLCanvasElement;
          return `${c.width}x${c.height}`;
        }),
      )
      .toBe("500x300");
    await close(page, 450, 250, BLUE);
    await page.locator("#screen").click({ position: { x: 350, y: 150 } });
    await expect.poll(() => evaluate(page, "log.join()")).toBe("hit");
  });

  test("a pixel ratio of 2 renders the page sharp and input still lands in CSS pixels", async ({
    viewer: page,
  }) => {
    await load(
      page,
      `<body style="margin:0;background:#3366cc"><div style="position:absolute;left:10px;top:10px;width:1px;height:20px;background:#000"></div>
        <button style="position:absolute;left:300px;top:100px;width:100px;height:100px"
        onclick="log.push('hit')">go</button>${LOG}`,
    );
    await close(page, 700, 500, BLUE);
    // The canvas keeps its CSS box; only its bitmap gains pixels.
    await page.evaluate(() => {
      const c = document.getElementById("screen") as HTMLCanvasElement;
      c.style.width = `${c.width}px`;
      c.style.height = `${c.height}px`;
    });
    await api(page, (v) => v.setPixelRatio(2));
    await expect.poll(() => evaluate(page, "devicePixelRatio")).toBe(2);
    // Layout stays in CSS pixels while the bitmap doubles.
    await expect.poll(() => evaluate(page, "innerWidth+'x'+innerHeight")).toBe("800x600");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const c = document.getElementById("screen") as HTMLCanvasElement;
          return `${c.width}x${c.height}`;
        }),
      )
      .toBe("1600x1200");
    await close(page, 1400, 1000, BLUE);
    // The 1 CSS px rule is two device pixels wide, with crisp edges.
    await close(page, 20, 40, [0, 0, 0]);
    await close(page, 21, 40, [0, 0, 0]);
    await close(page, 22, 40, BLUE);
    await close(page, 19, 40, BLUE);
    await page.locator("#screen").click({ position: { x: 350, y: 150 } });
    await expect.poll(() => evaluate(page, "log.join()")).toBe("hit");
  });

  test("a failed navigation rejects", async ({ viewer: page }) => {
    const message = await page.evaluate(async () => {
      try {
        await (Reflect.get(window, "ksViewer") as ViewerApi).load("http://127.0.0.1:1/");
        return "resolved";
      } catch (e) {
        return String(e);
      }
    });
    expect(message).not.toBe("resolved");
  });

  test("an engine close rejects requests and shows closed", async ({ viewer: page }) => {
    await load(page, `<body style="margin:0;background:#3366cc">`);
    await close(page, 600, 400, BLUE);
    await api(page, (v) => v.client.send("Browser.close").catch(() => undefined));
    await expect(page.locator("#status")).toHaveText(/^closed/);
    const after = await page.evaluate(async () => {
      try {
        await (Reflect.get(window, "ksViewer") as ViewerApi).evaluate("1");
        return "resolved";
      } catch (e) {
        return String(e);
      }
    });
    expect(after).not.toBe("resolved");
  });

  test("closing the viewed target shows closed", async ({ viewer: page }) => {
    await api(page, (v) => v.client.send("Target.closeTarget", { targetId: v.targetId }));
    await expect(page.locator("#status")).toHaveText(/^closed/);
  });
});
