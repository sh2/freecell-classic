/* =========================================================
 * Service Worker (クラシック形式。import / export は使わない)
 * - 版ごとの不変キャッシュをプリキャッシュし、読み取り専用の
 *   Cache-First でオフライン起動する
 * - キャッシュ名は対象ファイル群の内容ハッシュに基づくため、
 *   版が混ざることはない。ファイルを変更したら CACHE_VERSION と
 *   個別ハッシュを更新する(単体テストが内容ハッシュとの一致を強制する)
 * - プリキャッシュ時は全件を取得して期待ハッシュと照合し終えてから
 *   自版キャッシュへまとめて書き込む。不一致や取得失敗があれば
 *   何も書き込まず install を失敗させ、旧版を無傷のまま残す
 * - 同名キャッシュが完全にある場合は上書きせず丸ごとスキップする。
 *   不完全な場合は前回 install の残骸として削除してやり直す
 * - install でプリキャッシュを終えたら skipWaiting() し、
 *   次回起動で新版へ切り替える。既存ページの制御が新版へ
 *   切り替わる場合もあるが、強制的な再読み込みは行わない
 * ========================================================= */

// プリキャッシュ対象ファイル群の内容ハッシュ(SHA-256)。
// 対象を変更したら単体テストの期待値を反映して更新すること。
const CACHE_VERSION = "d0e4c11002cdcfc0fbf676e4d8213e76dbc7a576f209de00e34008682cfab1a2";
const CACHE_NAME = `freecell-${CACHE_VERSION}`;
const CACHE_PREFIX = "freecell-";
const INDEX_URL = new URL("./index.html", self.location.href).href;
const SCOPE_URL = new URL("./", self.location.href).href;

// プリキャッシュ対象。src/js/ は solver.worker.js とその依存を含む全ファイル。
const PRECACHE_URLS = [
  "./index.html",
  "./manifest.webmanifest",
  "./src/css/style.css",
  "./src/js/analytics-beacon.js",
  "./src/js/app.js",
  "./src/js/card-animations.js",
  "./src/js/constants.js",
  "./src/js/deal-animation.js",
  "./src/js/deal.js",
  "./src/js/drag-physics.js",
  "./src/js/fx.js",
  "./src/js/game-state.js",
  "./src/js/hint-sheen.js",
  "./src/js/hint-view.js",
  "./src/js/interactions.js",
  "./src/js/landing-effects.js",
  "./src/js/landing-fx.js",
  "./src/js/main.js",
  "./src/js/rules.js",
  "./src/js/solution-cache.js",
  "./src/js/solver-client.js",
  "./src/js/solver.js",
  "./src/js/solver.worker.js",
  "./src/js/victory-cascade-view.js",
  "./src/js/victory-cascade.js",
  "./src/js/view.js",
  "./src/img/favicon.svg",
];

// プリキャッシュ対象それぞれの期待 SHA-256 ハッシュ。
// ファイルを変更したら単体テストの期待値を反映して更新すること。
const PRECACHE_HASHES = {
  "./index.html": "698b84c5b606c2729a0fc085ea9d7dd03d422d468161a60dd7fdf33657428d0e",
  "./manifest.webmanifest": "4c51b785e6952ff385fde4ea6de553a755ecd6d5407d6bb10187603ca9be3553",
  "./src/css/style.css": "a5fa6781354dfd6eea19c587031d9839ca1d78007fb37fe895e103a80a03ec63",
  "./src/js/analytics-beacon.js": "d09dac2f7cebd02f4b254e695d668352b8bb0d755147d65182c5cfca7faeec12",
  "./src/js/app.js": "9712ac1d8897af3f6445b0ad1bbaafb883479e01fd7407689d3583396f059d6d",
  "./src/js/card-animations.js": "349ba2a8c953e5495597b1632b8231061c1626551edece64b657a2249a107df3",
  "./src/js/constants.js": "98a8f67bd9c37e25e3df94ce7dddfe43ce2ec79154e5bc3f787e47cc3f9a008c",
  "./src/js/deal-animation.js": "c17894155e6425a71b895cd09a2b7f75ad914ecb31d9035d6f1f05c6b743e706",
  "./src/js/deal.js": "bac55c5cced0ef274d64484dcecb1bff7dd0cf38fcb07784b3faea6499170658",
  "./src/js/drag-physics.js": "3727ee5994f9e4bbc1a060ef5da50a4d19e7aa17f9bad59419bc9f71bd268126",
  "./src/js/fx.js": "a0c6ac6a4862763cd60e1c6d4580db1d4a75aedb0225ba90b75eb41c60247d39",
  "./src/js/game-state.js": "3843e31af3cb3f839d3911b4310b8062f8986ab11d37d64dbccd83be945a5450",
  "./src/js/hint-sheen.js": "8158fbd3b0094173b684b7c32a68eae37ca3c26801d7113be0a085e0939d000b",
  "./src/js/hint-view.js": "87b77ab1d1e9db572003788d072d0feb18d6a39505d75717fb76a7f731621ffd",
  "./src/js/interactions.js": "e862e9ca2f9004b644d7998b365364aa7152185fb6f2a1aa4afe3864a24f211b",
  "./src/js/landing-effects.js": "ae38f133f5bf7e7f2931b35e6cd018a03870d4f418ff1c57273a12b7e18d0097",
  "./src/js/landing-fx.js": "025aaaae4aedcec9b1fc2f59909720a66b2106fa7eed0ae8de7ef1a0fd1d406d",
  "./src/js/main.js": "e498a9785a5b059a0c4c5c717317f532c997875ded7c5fc7ee5e613fe6a44482",
  "./src/js/rules.js": "e9161295d92074dbf5c2626717c9037f26fb00d80c41403bf09b77bea4bf6c7f",
  "./src/js/solution-cache.js": "9f86eab107990388727e8cb1941ef199b574d6a7213aa88941b622b7b33bb507",
  "./src/js/solver-client.js": "ccb563374a6640cd22dc3c300028fef17b05774fc5abae177bd0de46d9006d33",
  "./src/js/solver.js": "cbfe95a3dfc7717665a9926dd5a85c0462ccd8389a2856aa0c9a73897d4d70e4",
  "./src/js/solver.worker.js": "77d8bd66275435882f56fd3e2e097f46705789469dbc8db0cbe5a1b6e097c113",
  "./src/js/victory-cascade-view.js": "1acb032c57f022bb1951e81d91c9dd4b88b7441072396cc8091ef968a2a59943",
  "./src/js/victory-cascade.js": "c0e7a117b1aadf4bb0af3bd2f3e195a1959b8b869dda9f040c203285f69b69dd",
  "./src/js/view.js": "607c30d537bd7f3f78f5e5b20e8ee788d8ddc7a235050e947d1f44ce6e8a4dd7",
  "./src/img/favicon.svg": "b630dab723901215524792c354ed084bbbbf824bc51c0967ffbd2d6df644ca63",
};

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)]
    .map((byte) => {
      return byte.toString(16).padStart(2, "0");
    })
    .join("");
}

async function fetchVerified(url) {
  // cache: "reload" で HTTP キャッシュ(max-age=600)から旧版を拾わない。
  const response = await fetch(new Request(url, { cache: "reload" }));
  if (!response.ok) {
    throw new Error(`precache fetch failed: ${url} (${response.status})`);
  }
  const actual = await sha256Hex(await response.clone().arrayBuffer());
  if (actual !== PRECACHE_HASHES[url]) {
    throw new Error(`precache hash mismatch: ${url}`);
  }
  return response;
}

async function precacheVerified() {
  // 全件を取得・照合し終えるまでキャッシュには一切書き込まない。
  const responses = [];
  for (const url of PRECACHE_URLS) {
    const response = await fetchVerified(url);
    responses.push(response);
  }
  const cache = await caches.open(CACHE_NAME);
  for (let index = 0; index < PRECACHE_URLS.length; index += 1) {
    await cache.put(new Request(PRECACHE_URLS[index]), responses[index]);
  }
}

async function isCacheComplete(cache) {
  const expectedUrls = PRECACHE_URLS.map((url) => {
    return new URL(url, self.location.href).href;
  });
  const cachedUrls = new Set(
    (await cache.keys()).map((request) => {
      return request.url;
    })
  );
  for (const url of expectedUrls) {
    if (!cachedUrls.has(url)) {
      return false;
    }
  }
  return true;
}

async function handleFetch(request) {
  const cache = await caches.open(CACHE_NAME);
  if (request.mode === "navigate") {
    // URL の形によらず、自版キャッシュの ./index.html を明示的に返す。
    const cachedIndex = await cache.match(INDEX_URL);
    if (cachedIndex) {
      return cachedIndex;
    }
    return fetch(request);
  }
  const cached = await cache.match(request);
  if (cached) {
    return cached;
  }
  return fetch(request);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys();
      if (cacheNames.includes(CACHE_NAME)) {
        const existingCache = await caches.open(CACHE_NAME);
        if (await isCacheComplete(existingCache)) {
          // 同名の完全なキャッシュがある場合は上書きせず丸ごとスキップする。
          await self.skipWaiting();
          return;
        }
        // 不完全な同名キャッシュは前回 install の残骸として削除してからやり直す。
        await caches.delete(CACHE_NAME);
      }
      await precacheVerified();
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // 自版が完全で、後続更新がない場合だけ旧版を消す(修復は行わない)。
      const cache = await caches.open(CACHE_NAME);
      const isComplete = await isCacheComplete(cache);
      const cacheNames = await caches.keys();
      let hasPendingUpdate = false;
      if (self.registration.installing || self.registration.waiting) {
        hasPendingUpdate = true;
      }
      if (isComplete && !hasPendingUpdate) {
        await Promise.all(
          cacheNames
            // GitHub Pages はオリジンを他プロジェクトと共有するため、自プロジェクト分に限る。
            .filter((cacheName) => {
              return cacheName.startsWith(CACHE_PREFIX) && cacheName !== CACHE_NAME;
            })
            .map((cacheName) => {
              return caches.delete(cacheName);
            })
        );
      }
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") {
    return;
  }
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }
  if (!url.href.startsWith(SCOPE_URL)) {
    return;
  }
  event.respondWith(handleFetch(request));
});
