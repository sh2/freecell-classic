import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";

function readRootText(relativePath) {
  return readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8");
}

function readRootJson(relativePath) {
  return JSON.parse(readRootText(relativePath));
}

function pngSize(relativePath) {
  const bytes = readFileSync(new URL(`../../${relativePath}`, import.meta.url));
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe("PWA manifest", () => {
  it("必須項目とインストール条件を満たす", () => {
    const manifest = readRootJson("manifest.webmanifest");
    expect(manifest.name).toBe("フリーセル");
    expect(manifest.short_name).toBe("フリーセル");
    expect(manifest.lang).toBe("ja");
    expect(manifest.display).toBe("standalone");
    expect(manifest.id).toBe("./");
    expect(manifest.start_url).toBe("./");
    expect(manifest.scope).toBe("./");
    expect(manifest.description).toBeTruthy();
  });

  it("id / start_url / scope とアイコン参照は先頭 / なしの相対パス", () => {
    const manifest = readRootJson("manifest.webmanifest");
    for (const value of [manifest.id, manifest.start_url, manifest.scope]) {
      expect(value.startsWith("/")).toBe(false);
    }
    for (const icon of manifest.icons) {
      expect(icon.src.startsWith("/")).toBe(false);
      expect(icon.type).toBe("image/png");
    }
  });

  it("description は index.html の説明と一致し、theme-color は manifest と同値", () => {
    const manifest = readRootJson("manifest.webmanifest");
    const html = readRootText("index.html");
    const description = html.match(/<meta name="description" content="([^"]+)"/)?.[1];
    const themeColor = html.match(/<meta name="theme-color" content="([^"]+)"/)?.[1];
    expect(manifest.description).toBe(description);
    expect(themeColor).toBe(manifest.theme_color);
    expect(manifest.theme_color).toBe("#1c6b48");
    expect(manifest.background_color).toBe("#1c6b48");
  });

  it("head に manifest と apple-touch-icon のリンクがある(相対パス)", () => {
    const html = readRootText("index.html");
    expect(html).toContain('<link rel="manifest" href="manifest.webmanifest" />');
    expect(html).toContain('<link rel="apple-touch-icon" href="src/img/apple-touch-icon.png" />');
  });

  it("アイコン 3 点が実在し、宣言寸法と PNG の寸法が一致する", () => {
    const manifest = readRootJson("manifest.webmanifest");
    const byKey = new Map(manifest.icons.map((icon) => [`${icon.sizes}:${icon.purpose}`, icon]));
    expect(byKey.get("192x192:any")).toMatchObject({ src: "src/img/icon-192.png", sizes: "192x192" });
    expect(byKey.get("512x512:any")).toMatchObject({ src: "src/img/icon-512.png", sizes: "512x512" });
    expect(byKey.get("512x512:maskable")).toMatchObject({
      src: "src/img/icon-maskable-512.png",
      sizes: "512x512",
    });
    for (const icon of manifest.icons) {
      expect(existsSync(new URL(`../../${icon.src}`, import.meta.url))).toBe(true);
      const [width, height] = icon.sizes.split("x").map(Number);
      expect(pngSize(icon.src)).toEqual({ width, height });
    }
    expect(pngSize("src/img/apple-touch-icon.png")).toEqual({ width: 180, height: 180 });
  });
});

describe("Service Worker のプリキャッシュ一覧", () => {
  function precacheUrls() {
    const source = readRootText("sw.js");
    const body = source.match(/const PRECACHE_URLS = \[([\s\S]*?)\];/)?.[1];
    expect(body).toBeTruthy();
    return [...body.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  }

  it("実ファイルと過不足なく一致する", () => {
    const jsFiles = readdirSync(new URL("../../src/js/", import.meta.url))
      .filter((name) => {
        return name.endsWith(".js");
      })
      .sort()
      .map((name) => {
        return `./src/js/${name}`;
      });
    const expected = [
      "./index.html",
      "./manifest.webmanifest",
      "./src/css/style.css",
      ...jsFiles,
      "./src/img/favicon.svg",
    ];
    expect([...precacheUrls()].sort()).toEqual([...expected].sort());
  });

  it("記載された全ファイルが実在し、ogp.png は含まれない", () => {
    const urls = precacheUrls();
    expect(urls).not.toContain("./src/img/ogp.png");
    for (const url of urls) {
      expect(url.startsWith("./")).toBe(true);
      expect(existsSync(new URL(`../../${url.slice(2)}`, import.meta.url)), url).toBe(true);
    }
  });

  it("CACHE_VERSION がプリキャッシュ対象の内容ハッシュと一致する", () => {
    const source = readRootText("sw.js");
    const declared = source.match(/const CACHE_VERSION = "([0-9a-f]+)";/)?.[1];
    expect(declared).toBeTruthy();
    // ハッシュ定義: PRECACHE_URLS の記載順に、URL と NUL と内容と NUL を連結した SHA-256。
    const hash = createHash("sha256");
    for (const url of precacheUrls()) {
      hash.update(url);
      hash.update("\0");
      hash.update(readFileSync(new URL(`../../${url.slice(2)}`, import.meta.url)));
      hash.update("\0");
    }
    const expected = hash.digest("hex");
    expect(
      declared,
      `CACHE_VERSION が内容ハッシュと一致しない。期待ハッシュ: ${expected}`
    ).toBe(expected);
    expect(source).toContain("const CACHE_NAME = `freecell-${CACHE_VERSION}`;");
  });

  it("プリキャッシュ対象それぞれの期待ハッシュが内容と一致する", () => {
    const source = readRootText("sw.js");
    const body = source.match(/const PRECACHE_HASHES = \{([\s\S]*?)\};/)?.[1];
    expect(body).toBeTruthy();
    const declared = new Map(
      [...body.matchAll(/"([^"]+)":\s*"([0-9a-f]{64})"/g)].map((match) => {
        return [match[1], match[2]];
      })
    );
    expect([...declared.keys()].sort()).toEqual([...precacheUrls()].sort());
    for (const url of precacheUrls()) {
      const expected = createHash("sha256")
        .update(readFileSync(new URL(`../../${url.slice(2)}`, import.meta.url)))
        .digest("hex");
      expect(declared.get(url), `${url} の期待ハッシュ不一致。期待値: ${expected}`).toBe(expected);
    }
  });

  it("クラシック形式で、読み取り専用 Cache-First と skipWaiting、旧キャッシュ削除ガードを持つ", () => {
    const source = readRootText("sw.js");
    expect(source).not.toMatch(/^\s*export\b/m);
    expect(source).not.toMatch(/^\s*import\b/m);
    expect(source).toContain('cache: "reload"');
    expect(source).not.toContain("no-cache");
    expect(source).not.toContain("STAGING");
    expect(source).toContain("await self.skipWaiting()");
    expect(source).not.toContain("clients.claim");
    expect(source).not.toContain("location.reload");
    // fetch ハンドラはキャッシュへ書き込まない(書き込みはプリキャッシュ時のみ)。
    const fetchBody = source.match(/async function handleFetch[\s\S]*?addEventListener\("install"/)?.[0];
    expect(fetchBody).toBeTruthy();
    expect(fetchBody).not.toContain(".put(");
    expect(source).toContain("crypto.subtle.digest");
    expect(source).toContain("PRECACHE_HASHES[url]");
    // プリキャッシュは全件の照合後にまとめて書き込み、一時キャッシュや修復は持たない。
    expect(source).not.toContain("TMP_CACHE_NAME");
    expect(source).not.toContain("ensurePrecache");
    const precacheBody = source.match(/async function precacheVerified[\s\S]*?async function isCacheComplete/)?.[0];
    expect(precacheBody).toBeTruthy();
    expect(precacheBody).toContain("responses.push(response)");
    expect(precacheBody).toContain("cache.put(new Request(PRECACHE_URLS[index]), responses[index])");
    expect(precacheBody.indexOf("responses.push(response)")).toBeLessThan(
      precacheBody.indexOf("caches.open(CACHE_NAME)")
    );
    // 不完全な同名キャッシュは残骸として install 側で削除してからやり直す。
    const installBody = source.match(/addEventListener\("install"[\s\S]*?addEventListener\("activate"/)?.[0];
    expect(installBody).toBeTruthy();
    expect(installBody).toContain("caches.delete(CACHE_NAME)");
    // activate は修復せず、完全性確認と削除ガードだけを行う。
    const activateBody = source.match(/addEventListener\("activate"[\s\S]*?addEventListener\("fetch"/)?.[0];
    expect(activateBody).toBeTruthy();
    expect(activateBody).not.toContain("precacheVerified()");
    expect(activateBody).toContain("isCacheComplete(cache)");
    expect(source).toContain("self.registration.installing");
    expect(source).toContain("self.registration.waiting");
    expect(source).toContain('cacheName.startsWith(CACHE_PREFIX)');
    expect(source).toContain('const CACHE_PREFIX = "freecell-"');
  });
});
