import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import * as state from "./helpers/state.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

/** 実ファイルを配信し、overrides で版を切り替えられるサーバー(max-age=600 付き)。 */
function startAppServer(overrides, hits, control) {
  return new Promise((resolve) => {
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      hits[url.pathname] = (hits[url.pathname] ?? 0) + 1;
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === "/") {
        pathname = "/index.html";
      }
      if (control.holdWorkerPromise && pathname === "/src/js/solver.worker.js") {
        await control.holdWorkerPromise;
      }
      const forcedStatus = control.statusOverrides?.get(pathname);
      if (forcedStatus) {
        response.statusCode = forcedStatus;
        response.end("forced error");
        return;
      }
      response.setHeader("Cache-Control", "public, max-age=600");
      const override = overrides.get(pathname);
      if (override !== undefined) {
        response.setHeader(
          "Content-Type",
          MIME_TYPES[extname(pathname)] ?? "application/octet-stream"
        );
        response.end(override);
        return;
      }
      const filePath = normalize(join(ROOT, pathname));
      if (!filePath.startsWith(ROOT)) {
        response.statusCode = 403;
        response.end();
        return;
      }
      try {
        response.setHeader(
          "Content-Type",
          MIME_TYPES[extname(pathname)] ?? "application/octet-stream"
        );
        response.end(readFileSync(filePath));
      } catch {
        response.statusCode = 404;
        response.end("not found");
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, origin: `http://127.0.0.1:${address.port}` });
    });
  });
}

async function closeServer(server) {
  if (typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }
  await new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

/** sw.js ソースからプリキャッシュ一覧を取り出す(単体テストと同じ定義順)。 */
function precacheUrlsFrom(source) {
  const body = source.match(/const PRECACHE_URLS = \[([\s\S]*?)\];/)?.[1];
  if (!body) {
    throw new Error("PRECACHE_URLS を取り出せませんでした");
  }
  return [...body.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

/** プリキャッシュ対象の内容ハッシュ(単体テストと同じ定義)。 */
function computeVersion(urls, overrides) {
  const hash = createHash("sha256");
  for (const url of urls) {
    hash.update(url);
    hash.update("\0");
    const pathname = `/${url.slice(2)}`;
    const content = overrides.get(pathname) ?? readFileSync(join(ROOT, url.slice(2)));
    hash.update(content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** 指定バージョンの内容ハッシュで CACHE_VERSION と個別ハッシュを置換した sw.js を作る。 */
function swSourceForVersion(originalSw, version, intendedOverrides = new Map()) {
  let replaced = originalSw.replace(
    /const CACHE_VERSION = "[0-9a-f]+";/,
    `const CACHE_VERSION = "${version}";`
  );
  if (replaced === originalSw) {
    throw new Error("CACHE_VERSION の置換に失敗しました");
  }
  for (const [pathname, content] of intendedOverrides) {
    if (pathname === "/sw.js") {
      continue;
    }
    const url = `.${pathname}`;
    const expected = createHash("sha256").update(content).digest("hex");
    const needle = `"${url}": "`;
    const at = replaced.indexOf(needle);
    if (at < 0) {
      throw new Error(`個別ハッシュの置換箇所が見つかりません: ${url}`);
    }
    replaced =
      replaced.slice(0, at + needle.length) + expected + replaced.slice(at + needle.length + 64);
  }
  return replaced;
}

function cacheNamesOf(targetPage) {
  return targetPage.evaluate(async () => {
    return caches.keys();
  });
}

function cachedTextOf(targetPage, cacheName, relativePath) {
  return targetPage.evaluate(
    async ({ cacheName: name, relativePath: path }) => {
      const names = await caches.keys();
      if (!names.includes(name)) {
        return null;
      }
      const cache = await caches.open(name);
      const response = await cache.match(new URL(path, location.href));
      if (!response) {
        return null;
      }
      return response.text();
    },
    { cacheName, relativePath }
  );
}

function registrationStatesOf(targetPage) {
  return targetPage.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) {
      return { active: null, waiting: null, installing: null };
    }
    return {
      active: registration.active?.state ?? null,
      waiting: registration.waiting?.state ?? null,
      installing: registration.installing?.state ?? null,
    };
  });
}

test("Service Worker: 明示登録後にオフライン再読み込みしても盤面・ヒント・自動解答が動く", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60000);
  await page.goto("/");
  await state.injectPageHelpers(page);

  // 本番登録(main.js の sh2.github.io ゲート)は維持したまま、テストでは
  // 127.0.0.1 から ./sw.js を明示登録して実動作を検証する。
  const scope = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.register("./sw.js", {
      scope: "./",
      updateViaCache: "none",
    });
    return registration.scope;
  });
  expect(scope).toBe(`${baseURL}/`);

  await expect
    .poll(
      async () => {
        return page.evaluate(async () => {
          const registration = await navigator.serviceWorker.getRegistration();
          if (!registration) {
            return null;
          }
          if (registration.active) {
            return registration.active.state;
          }
          if (registration.waiting) {
            return registration.waiting.state;
          }
          if (registration.installing) {
            return registration.installing.state;
          }
          return null;
        });
      },
      { timeout: 15000 }
    )
    .toBe("activated");

  // プリキャッシュ(27 ファイル)完了を待つ。
  await expect
    .poll(
      async () => {
        return page.evaluate(async () => {
          let total = 0;
          const cacheNames = await caches.keys();
          for (const cacheName of cacheNames) {
            const cache = await caches.open(cacheName);
            total += (await cache.keys()).length;
          }
          return total;
        });
      },
      { timeout: 15000 }
    )
    .toBeGreaterThanOrEqual(27);

  const hasIndex = await page.evaluate(async () => {
    return Boolean(await caches.match(new URL("./index.html", location.href).href));
  });
  expect(hasIndex).toBe(true);
  // 未制御ページのオンライン再読み込みでも SW 経由で盤面が出る。
  await page.reload();
  await expect(page.locator("#game .card")).toHaveCount(52);

  await page.context().setOffline(true);
  await page.reload();
  // オフライン再読み込み後も SW が制御している。
  expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await expect(page.locator("#game .card")).toHaveCount(52);

  await state.injectPageHelpers(page);
  await state.startGame(page, 1);
  await state.setBoard(page, state.nearWinBoard());

  // ヒント: solver.worker.js をオフラインで生成して解く。
  await page.click("#hint-btn");
  await expect(page.locator("#toast")).toContainText("ヒント", { timeout: 10000 });
  await expect(page.locator("#game .card.hint-source")).toBeVisible({ timeout: 2000 });

  // 自動解答: ヒントで作った解キャッシュに当たらない盤面(♠K のフリーセル位置違い)で、
  // 再度 Worker を生成する形で検証する。再生が速くクリック中に終わるため check() でなく click()。
  const pile = (suit) => Array.from({ length: 13 }, (_, r) => r * 4 + suit);
  await state.startGame(page, 1);
  await state.setBoard(page, {
    cascades: Array.from({ length: 8 }, () => []),
    freeCells: [51, null, null, null],
    foundations: [pile(0), pile(1), pile(2), pile(3).slice(0, 12)],
  });
  await page.locator("#auto-solve-toggle").click();
  await expect(page.locator("#overlay")).toBeVisible({ timeout: 10000 });
  await expect(page.locator("#auto-solve-toggle")).not.toBeChecked();
  expect((await state.state(page)).won).toBe(true);
});

test("Service Worker 更新: 版ハッシュ更新で skipWaiting activate し次回起動で新版・旧キャッシュ削除・オフライン動作する", async ({
  page,
}) => {
  test.setTimeout(90000);
  const overrides = new Map();
  const hits = {};
  const control = {};
  const { server, origin } = await startAppServer(overrides, hits, control);
  const originalWorker = readFileSync(join(ROOT, "src/js/solver.worker.js"), "utf8");
  const originalSw = readFileSync(join(ROOT, "sw.js"), "utf8");
  const urls = precacheUrlsFrom(originalSw);
  const declaredVersion = originalSw.match(/const CACHE_VERSION = "([0-9a-f]+)";/)?.[1];
  const versionV1 = computeVersion(urls, overrides);
  expect(declaredVersion).toBe(versionV1);
  const cacheV1 = `freecell-${versionV1}`;
  const workerPath = "./src/js/solver.worker.js";

  try {
    await page.goto(`${origin}/`);
    await state.injectPageHelpers(page);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("./sw.js", {
        scope: "./",
        updateViaCache: "none",
      });
    });
    await expect
      .poll(
        async () => {
          return (await registrationStatesOf(page)).active;
        },
        { timeout: 15000 }
      )
      .toBe("activated");
    await expect.poll(async () => cacheNamesOf(page), { timeout: 15000 }).toContain(cacheV1);
    expect(await cachedTextOf(page, cacheV1, workerPath)).not.toContain("WORKER-");

    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await state.injectPageHelpers(page);

    // skipWaiting による既存ページの controller 切り替えを観測する。
    await page.evaluate(() => {
      window.__controllerChanges = 0;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        window.__controllerChanges += 1;
      });
    });

    // 版ハッシュを更新した新版を配信する(max-age=600 環境)。
    overrides.set("/src/js/solver.worker.js", `${originalWorker}\n// WORKER-V2\n`);
    const versionV2 = computeVersion(urls, overrides);
    const cacheV2 = `freecell-${versionV2}`;
    expect(versionV2).not.toBe(versionV1);
    overrides.set("/sw.js", swSourceForVersion(originalSw, versionV2, overrides));
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
    });

    // ページを閉じずに skipWaiting で activate し、旧キャッシュが消える。
    await expect
      .poll(
        async () => {
          return page.evaluate(
            async ({ v1Name, v2Name, workerPath: path }) => {
              const names = await caches.keys();
              let hasWorkerV2 = false;
              if (names.includes(v2Name)) {
                const cache = await caches.open(v2Name);
                const response = await cache.match(new URL(path, location.href));
                const text = response ? await response.text() : "";
                hasWorkerV2 = text.includes("WORKER-V2");
              }
              return {
                hasV1: names.includes(v1Name),
                hasV2: names.includes(v2Name),
                hasWorkerV2,
              };
            },
            { v1Name: cacheV1, v2Name: cacheV2, workerPath }
          );
        },
        { timeout: 15000 }
      )
      .toEqual({ hasV1: false, hasV2: true, hasWorkerV2: true });

    // 再読み込みなしでも controller が切り替わり、旧ページのままヒント・自動解答が動く。
    await expect
      .poll(
        async () => {
          return page.evaluate(() => window.__controllerChanges ?? 0);
        },
        { timeout: 10000 }
      )
      .toBeGreaterThanOrEqual(1);
    await state.setBoard(page, state.nearWinBoard());
    await page.click("#hint-btn");
    await expect(page.locator("#toast")).toContainText("ヒント", { timeout: 10000 });
    const pileForAlt = (suit) => Array.from({ length: 13 }, (_, r) => r * 4 + suit);
    await state.startGame(page, 1);
    await state.setBoard(page, {
      cascades: Array.from({ length: 8 }, () => []),
      freeCells: [51, null, null, null],
      foundations: [pileForAlt(0), pileForAlt(1), pileForAlt(2), pileForAlt(3).slice(0, 12)],
    });
    await page.locator("#auto-solve-toggle").click();
    await expect(page.locator("#overlay")).toBeVisible({ timeout: 10000 });
    expect((await state.state(page)).won).toBe(true);

    // 次回の再読み込みで新版キャッシュから起動し、オフラインでも動く。
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await page.context().setOffline(true);
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await state.injectPageHelpers(page);
    await state.startGame(page, 1);
    await state.setBoard(page, state.nearWinBoard());
    await page.click("#hint-btn");
    await expect(page.locator("#toast")).toContainText("ヒント", { timeout: 10000 });
    const pile = (suit) => Array.from({ length: 13 }, (_, r) => r * 4 + suit);
    await state.startGame(page, 1);
    await state.setBoard(page, {
      cascades: Array.from({ length: 8 }, () => []),
      freeCells: [51, null, null, null],
      foundations: [pile(0), pile(1), pile(2), pile(3).slice(0, 12)],
    });
    await page.locator("#auto-solve-toggle").click();
    await expect(page.locator("#overlay")).toBeVisible({ timeout: 10000 });
    expect((await state.state(page)).won).toBe(true);
  } finally {
    await closeServer(server);
  }
});

test("Service Worker 並行更新: A の activate と B の install が重なっても B のキャッシュが欠損しない", async ({
  page,
}) => {
  test.setTimeout(90000);
  const overrides = new Map();
  const hits = {};
  const control = {};
  const { server, origin } = await startAppServer(overrides, hits, control);
  const originalWorker = readFileSync(join(ROOT, "src/js/solver.worker.js"), "utf8");
  const originalSw = readFileSync(join(ROOT, "sw.js"), "utf8");
  const urls = precacheUrlsFrom(originalSw);
  const versionV1 = computeVersion(urls, overrides);
  const cacheV1 = `freecell-${versionV1}`;
  const workerPath = "./src/js/solver.worker.js";
  let releaseWorker = () => {};

  try {
    await page.goto(`${origin}/`);
    await state.injectPageHelpers(page);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("./sw.js", {
        scope: "./",
        updateViaCache: "none",
      });
    });
    await expect
      .poll(
        async () => {
          return (await registrationStatesOf(page)).active;
        },
        { timeout: 15000 }
      )
      .toBe("activated");
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await state.injectPageHelpers(page);

    // 更新 A を配信する。activate の冒頭にテスト専用の遅延を注入し、
    // B の install と activate が重なる時間を決定的に作る。
    overrides.set("/src/js/solver.worker.js", `${originalWorker}\n// WORKER-A\n`);
    const versionA = computeVersion(urls, overrides);
    const cacheA = `freecell-${versionA}`;
    let swA = swSourceForVersion(originalSw, versionA, overrides);
    const activateNeedle = "(async () => {\n      // 自版が完全で、後続更新がない場合だけ旧版を消す(修復は行わない)。";
    if (!swA.includes(activateNeedle)) {
      throw new Error("activate への遅延注入箇所が見つかりません");
    }
    swA = swA.replace(
      activateNeedle,
      "(async () => {\n      await new Promise((resolve) => {\n        setTimeout(resolve, 5000);\n      });\n      // 自版が完全で、後続更新がない場合だけ旧版を消す(修復は行わない)。"
    );
    overrides.set("/sw.js", swA);
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
    });
    await expect
      .poll(
        async () => {
          return (await registrationStatesOf(page)).active;
        },
        { timeout: 15000 }
      )
      .toBe("activating");

    // A が activating の間に更新 B を配信し、Worker 取得を保留して install を止める。
    overrides.set("/src/js/solver.worker.js", `${originalWorker}\n// WORKER-B\n`);
    const versionB = computeVersion(urls, overrides);
    const cacheB = `freecell-${versionB}`;
    expect(versionB).not.toBe(versionA);
    overrides.set("/sw.js", swSourceForVersion(originalSw, versionB, overrides));
    control.holdWorkerPromise = new Promise((resolve) => {
      releaseWorker = resolve;
    });
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
    });
    await expect
      .poll(
        async () => {
          return (await registrationStatesOf(page)).installing;
        },
        { timeout: 15000 }
      )
      .toBe("installing");
    // 照合が全件そろう前(B の Worker 取得が保留中)は、B キャッシュへ何も書かれていない。
    expect(await cacheNamesOf(page)).not.toContain(cacheB);

    // A の activate が完了しても、install 中の B は消えず、旧版も残る(削除ガード)。
    await expect
      .poll(
        async () => {
          return (await registrationStatesOf(page)).active;
        },
        { timeout: 15000 }
      )
      .toBe("activated");
    const namesAfterA = await cacheNamesOf(page);
    expect(namesAfterA).not.toContain(cacheB);
    expect(namesAfterA).toContain(cacheA);
    expect(namesAfterA).toContain(cacheV1);

    // B の install を完了させる。B が activate して旧版をまとめて消す。
    releaseWorker();
    control.holdWorkerPromise = null;
    await expect
      .poll(
        async () => {
          return page.evaluate(
            async ({ cacheB: nameB, workerPath: path }) => {
              const names = await caches.keys();
              let countB = -1;
              let hasWorkerB = false;
              if (names.includes(nameB)) {
                const cache = await caches.open(nameB);
                countB = (await cache.keys()).length;
                const response = await cache.match(new URL(path, location.href));
                const text = response ? await response.text() : "";
                hasWorkerB = text.includes("WORKER-B");
              }
              return { names, countB, hasWorkerB };
            },
            { cacheB, workerPath }
          );
        },
        { timeout: 15000 }
      )
      .toEqual({ names: [cacheB], countB: 27, hasWorkerB: true });
    expect(cacheA).not.toBe(cacheB);

    // 更新後のオフライン起動で盤面とヒントが動く(B キャッシュが完全である証拠)。
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await page.context().setOffline(true);
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await state.injectPageHelpers(page);
    await state.startGame(page, 1);
    await state.setBoard(page, state.nearWinBoard());
    await page.click("#hint-btn");
    await expect(page.locator("#toast")).toContainText("ヒント", { timeout: 10000 });
  } finally {
    releaseWorker();
    control.holdWorkerPromise = null;
    await closeServer(server);
  }
});

test("Service Worker: 取得ハッシュ不一致の配信では install が失敗して旧版が残り、正しい配信で新版が適用される", async ({
  page,
}) => {
  test.setTimeout(90000);
  const overrides = new Map();
  const hits = {};
  const control = {};
  const { server, origin } = await startAppServer(overrides, hits, control);
  const originalWorker = readFileSync(join(ROOT, "src/js/solver.worker.js"), "utf8");
  const originalSw = readFileSync(join(ROOT, "sw.js"), "utf8");
  const urls = precacheUrlsFrom(originalSw);
  const versionV1 = computeVersion(urls, overrides);
  const cacheV1 = `freecell-${versionV1}`;
  const workerPath = "./src/js/solver.worker.js";

  try {
    await page.goto(`${origin}/`);
    await state.injectPageHelpers(page);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("./sw.js", {
        scope: "./",
        updateViaCache: "none",
      });
    });
    await expect
      .poll(
        async () => {
          return (await registrationStatesOf(page)).active;
        },
        { timeout: 15000 }
      )
      .toBe("activated");
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await state.injectPageHelpers(page);

    // 意図する新版 Worker の内容とハッシュで新版 sw.js を作る。
    const intendedWorker = `${originalWorker}\n// WORKER-V2\n`;
    const intendedOverrides = new Map([["/src/js/solver.worker.js", intendedWorker]]);
    const versionV2 = computeVersion(urls, intendedOverrides);
    const cacheV2 = `freecell-${versionV2}`;
    const swV2 = swSourceForVersion(originalSw, versionV2, intendedOverrides);
    // 配信不整合: sw.js は新版だが Worker は旧版のまま返す。
    overrides.set("/sw.js", swV2);
    overrides.set("/src/js/solver.worker.js", originalWorker);
    const workerHitsBefore = hits["/src/js/solver.worker.js"] ?? 0;
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
    });
    // install が Worker を取得したことを同期点にして、失敗後の状態を待つ。
    await expect
      .poll(
        async () => {
          return hits["/src/js/solver.worker.js"] ?? 0;
        },
        { timeout: 15000 }
      )
      .toBeGreaterThan(workerHitsBefore);
    await expect
      .poll(
        async () => {
          return page.evaluate(
            async ({ v1Name, v2Name }) => {
              const names = await caches.keys();
              const registration = await navigator.serviceWorker.getRegistration();
              return {
                hasV1: names.includes(v1Name),
                hasV2: names.includes(v2Name),
                installing: registration?.installing?.state ?? null,
                waiting: registration?.waiting?.state ?? null,
              };
            },
            { v1Name: cacheV1, v2Name: cacheV2 }
          );
        },
        { timeout: 15000 }
      )
      .toEqual({ hasV1: true, hasV2: false, installing: null, waiting: null });
    expect(await cachedTextOf(page, cacheV1, workerPath)).not.toContain("WORKER-V2");

    // 旧版のままオフライン起動でき、ヒントも動く。
    await page.context().setOffline(true);
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await state.injectPageHelpers(page);
    await state.startGame(page, 1);
    await state.setBoard(page, state.nearWinBoard());
    await page.click("#hint-btn");
    await expect(page.locator("#toast")).toContainText("ヒント", { timeout: 10000 });
    await page.context().setOffline(false);

    // 正しい内容を配信し直すと、同じ新版 sw.js で更新が適用される。
    overrides.set("/src/js/solver.worker.js", intendedWorker);
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
    });
    await expect
      .poll(
        async () => {
          return page.evaluate(
            async ({ v1Name, v2Name, workerPath: path }) => {
              const names = await caches.keys();
              let hasWorkerV2 = false;
              if (names.includes(v2Name)) {
                const cache = await caches.open(v2Name);
                const response = await cache.match(new URL(path, location.href));
                const text = response ? await response.text() : "";
                hasWorkerV2 = text.includes("WORKER-V2");
              }
              return {
                hasV1: names.includes(v1Name),
                hasV2: names.includes(v2Name),
                hasWorkerV2,
              };
            },
            { v1Name: cacheV1, v2Name: cacheV2, workerPath }
          );
        },
        { timeout: 15000 }
      )
      .toEqual({ hasV1: false, hasV2: true, hasWorkerV2: true });
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await page.context().setOffline(true);
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await state.injectPageHelpers(page);
    await state.startGame(page, 1);
    await state.setBoard(page, state.nearWinBoard());
    await page.click("#hint-btn");
    await expect(page.locator("#toast")).toContainText("ヒント", { timeout: 10000 });
  } finally {
    await closeServer(server);
  }
});

test("Service Worker: CACHE_VERSION 据え置きの更新では同名キャッシュを上書きせず内容が変わらない", async ({
  page,
}) => {
  test.setTimeout(90000);
  const overrides = new Map();
  const hits = {};
  const control = {};
  const { server, origin } = await startAppServer(overrides, hits, control);
  const originalWorker = readFileSync(join(ROOT, "src/js/solver.worker.js"), "utf8");
  const originalSw = readFileSync(join(ROOT, "sw.js"), "utf8");
  const urls = precacheUrlsFrom(originalSw);
  const versionV1 = computeVersion(urls, overrides);
  const cacheV1 = `freecell-${versionV1}`;
  const workerPath = "./src/js/solver.worker.js";

  try {
    await page.goto(`${origin}/`);
    await state.injectPageHelpers(page);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("./sw.js", {
        scope: "./",
        updateViaCache: "none",
      });
    });
    await expect
      .poll(
        async () => {
          return (await registrationStatesOf(page)).active;
        },
        { timeout: 15000 }
      )
      .toBe("activated");
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await state.injectPageHelpers(page);
    expect(await cachedTextOf(page, cacheV1, workerPath)).not.toContain("WORKER-");

    // CACHE_VERSION は据え置きのまま、内容だけ変えた SW を配信する。
    // install の冒頭に同期用のマーカー書き込みだけを注入する(版定数は変更しない)。
    overrides.set("/src/js/solver.worker.js", `${originalWorker}\n// WORKER-SAMEVERSION\n`);
    let swSameVersion = originalSw;
    const installNeedle = "(async () => {\n      const cacheNames = await caches.keys();";
    if (!swSameVersion.includes(installNeedle)) {
      throw new Error("install へのマーカー注入箇所が見つかりません");
    }
    swSameVersion = swSameVersion.replace(
      installNeedle,
      "(async () => {\n      const markerCache = await caches.open(\"e2e-marker\");\n      await markerCache.put(new Request(\"./marker.txt\"), new Response(\"installed\"));\n      const cacheNames = await caches.keys();"
    );
    expect(swSameVersion).toContain(`const CACHE_VERSION = "${versionV1}";`);
    overrides.set("/sw.js", swSameVersion);
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
    });
    // マーカーで install 試行の開始を同期し、完了(installing 消滅)を待つ。
    await expect.poll(async () => cacheNamesOf(page), { timeout: 15000 }).toContain("e2e-marker");
    await expect
      .poll(
        async () => {
          return (await registrationStatesOf(page)).installing;
        },
        { timeout: 15000 }
      )
      .toBeNull();

    // 同名キャッシュは件数・内容とも変わっていない。
    const snapshot = await page.evaluate(
      async ({ cacheName: name, workerPath: path }) => {
        const names = await caches.keys();
        const cache = await caches.open(name);
        const response = await cache.match(new URL(path, location.href));
        const text = response ? await response.text() : "";
        return {
          names: names.sort(),
          count: (await cache.keys()).length,
          hasSameVersionMarker: text.includes("WORKER-SAMEVERSION"),
        };
      },
      { cacheName: cacheV1, workerPath }
    );
    expect(snapshot).toEqual({
      names: ["e2e-marker", cacheV1].sort(),
      count: 27,
      hasSameVersionMarker: false,
    });
    expect(await cachedTextOf(page, cacheV1, workerPath)).not.toContain("WORKER-");

    // オフラインでも旧内容の Worker が返り、ヒントが動く。
    await page.context().setOffline(true);
    const offlineWorker = await page.evaluate(async () => {
      const response = await fetch("./src/js/solver.worker.js");
      return response.text();
    });
    expect(offlineWorker).not.toContain("WORKER-SAMEVERSION");
    await state.setBoard(page, state.nearWinBoard());
    await page.click("#hint-btn");
    await expect(page.locator("#toast")).toContainText("ヒント", { timeout: 10000 });
  } finally {
    await closeServer(server);
  }
});

test("Service Worker: 不完全な同名キャッシュは残骸として削除され作り直されて完全になる", async ({
  page,
}) => {
  test.setTimeout(90000);
  const overrides = new Map();
  const hits = {};
  const control = { statusOverrides: new Map() };
  const { server, origin } = await startAppServer(overrides, hits, control);
  const originalSw = readFileSync(join(ROOT, "sw.js"), "utf8");
  const urls = precacheUrlsFrom(originalSw);
  const versionV1 = computeVersion(urls, overrides);
  const cacheV1 = `freecell-${versionV1}`;
  const workerPath = "./src/js/solver.worker.js";
  const cacheSnapshot = (targetPage) =>
    targetPage.evaluate(
      async ({ cacheName: name, workerPath: path }) => {
        const names = await caches.keys();
        const registration = await navigator.serviceWorker.getRegistration();
        let count = -1;
        let hasWorker = false;
        if (names.includes(name)) {
          const cache = await caches.open(name);
          count = (await cache.keys()).length;
          hasWorker = Boolean(await cache.match(new URL(path, location.href)));
        }
        return {
          names: names.sort(),
          count,
          hasWorker,
          installing: registration?.installing?.state ?? null,
          waiting: registration?.waiting?.state ?? null,
        };
      },
      { cacheName: cacheV1, workerPath }
    );

  try {
    await page.goto(`${origin}/`);
    await state.injectPageHelpers(page);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("./sw.js", {
        scope: "./",
        updateViaCache: "none",
      });
    });
    await expect
      .poll(
        async () => {
          return (await registrationStatesOf(page)).active;
        },
        { timeout: 15000 }
      )
      .toBe("activated");
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);

    // 同名キャッシュから Worker 1件だけを消して、install 中断の残骸を模擬する。
    await page.evaluate(
      async ({ cacheName: name, workerPath: path }) => {
        const cache = await caches.open(name);
        await cache.delete(new URL(path, location.href));
      },
      { cacheName: cacheV1, workerPath }
    );
    expect(await cacheSnapshot(page)).toEqual({
      names: [cacheV1],
      count: 26,
      hasWorker: false,
      installing: null,
      waiting: null,
    });

    // 欠損状態でもオフライン再読み込みで盤面が出る(index は残っている)。
    await page.context().setOffline(true);
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await page.context().setOffline(false);

    // 同版更新で作り直しを試みるが、Worker の取得が HTTP 503 で失敗する。
    overrides.set("/sw.js", `${originalSw}\n// SW-REPAIR-ATTEMPT\n`);
    control.statusOverrides.set("/src/js/solver.worker.js", 503);
    const workerHitsBefore = hits["/src/js/solver.worker.js"] ?? 0;
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
    });
    await expect
      .poll(
        async () => {
          return hits["/src/js/solver.worker.js"] ?? 0;
        },
        { timeout: 15000 }
      )
      .toBeGreaterThan(workerHitsBefore);
    // 作り直しは失敗する。残骸は削除済みで、照合が揃う前に何も書き込まれていない。
    await expect.poll(async () => cacheSnapshot(page), { timeout: 15000 }).toEqual({
      names: [],
      count: -1,
      hasWorker: false,
      installing: null,
      waiting: null,
    });

    // 取得が成功すれば同じ更新で作り直しが完了する。
    control.statusOverrides.delete("/src/js/solver.worker.js");
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
    });
    await expect.poll(async () => cacheSnapshot(page), { timeout: 15000 }).toEqual({
      names: [cacheV1],
      count: 27,
      hasWorker: true,
      installing: null,
      waiting: null,
    });
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await page.context().setOffline(true);
    await page.reload();
    await expect(page.locator("#game .card")).toHaveCount(52);
    await state.injectPageHelpers(page);
    await state.startGame(page, 1);
    await state.setBoard(page, state.nearWinBoard());
    await page.click("#hint-btn");
    await expect(page.locator("#toast")).toContainText("ヒント", { timeout: 10000 });
  } finally {
    await closeServer(server);
  }
});
