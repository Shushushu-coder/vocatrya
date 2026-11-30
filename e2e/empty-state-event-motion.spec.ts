import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { transpileModule, ModuleKind, ScriptTarget } from "typescript";
import { masterPaths } from "../src/components/brand/geometry";

test.use({ video: { mode: "on", size: { width: 960, height: 640 } } });

test("central brand presence is idle-static and click twist converges, rotates and returns", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.setContent(`<style>
    body { margin:0; display:grid; place-items:center; height:100vh; background:white; font:14px sans-serif; color:#111; }
    main { display:flex; align-items:center; flex-direction:column; gap:24px; }
    svg { width:72px; height:72px; fill:currentColor; overflow:visible; }
    path { transform-box:view-box; transform-origin:0 0; }
  </style><main><svg viewBox="0 0 144 144"><g data-spin=""><g transform="translate(-9 -16)">${masterPaths.map(d => `<path d="${d}"/>`).join("")}</g></g></svg>
  <p>Central A1.5 · event presence review</p></main>`);
  const source = readFileSync("src/components/brand/motion.js", "utf8");
  const compiled = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2020 } }).outputText;
  await page.addScriptTag({ content: `(() => { const exports = {}; ${compiled}
    window.presence = exports.mountVocatryaMotion(document.querySelector("svg"), "review", "idle");
  })();` });
  const mark = page.locator("svg");
  const snapshot = () => mark.evaluate(svg => ({
    rotation: svg.querySelector("[data-spin]")?.getAttribute("transform") || "",
    distances: [...svg.querySelectorAll("path")].map(el => {
      const m = new DOMMatrix(getComputedStyle(el).transform);
      return Math.hypot(m.e, m.f);
    }),
    fills: [...svg.querySelectorAll("path")].map(el => el.style.fill),
  }));
  await expect.poll(snapshot).toMatchObject({ rotation: "", distances: [0, 0, 0] });
  await page.waitForTimeout(1200);
  expect(await snapshot()).toMatchObject({ rotation: "", distances: [0, 0, 0] });
  await page.screenshot({ path: testInfo.outputPath("idle-static.png") });

  const samples = await mark.evaluate(async svg => {
    (window as unknown as { presence: { twist(): void } }).presence.twist();
    const spin = svg.querySelector("[data-spin]")!;
    const start = performance.now();
    const result: { t: number; rotation: string; distances: number[] }[] = [];
    while (performance.now() - start < 760) {
      await new Promise(requestAnimationFrame);
      result.push({
        t: performance.now() - start,
        rotation: spin.getAttribute("transform") || "",
        distances: [...svg.querySelectorAll("path")].map(el => {
          const m = new DOMMatrix(getComputedStyle(el).transform);
          return Math.hypot(m.e, m.f);
        }),
      });
    }
    return result;
  });
  expect(samples.some(s => s.t >= 150 && s.t <= 570 && s.rotation.includes("rotate("))).toBe(true);
  expect(samples.some(s => s.t >= 180 && s.t <= 500 && s.distances.every(d => d > 3))).toBe(true);
  expect(samples.filter(s => s.t >= 690).every(s => !s.rotation && s.distances.every(d => d < .1))).toBe(true);
  await testInfo.attach("twist-frames", { body: JSON.stringify(samples), contentType: "application/json" });
  await page.screenshot({ path: testInfo.outputPath("twist-return.png") });

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForTimeout(100);
  await page.evaluate(() => (window as unknown as { presence: { twist(): void } }).presence.twist());
  await page.waitForTimeout(750);
  expect(await snapshot()).toMatchObject({ rotation: "", distances: [0, 0, 0] });
  await page.screenshot({ path: testInfo.outputPath("reduced-motion.png") });
});
