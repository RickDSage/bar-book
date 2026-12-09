// Builds the public GitHub Pages site (index, offline worker, manifest, icons) into the bar-book repo.
const fs = require("fs");
const { chromium } = require("playwright");
const OUT = process.argv[2];
const VERSION = new Date().toISOString().slice(0, 16);
// Live team feed: only built once the owner's Firebase web config is in firebase-config.json at the repo root (the config
// is public by design; access is controlled by firestore.rules). --emu builds a copy that talks to the local emulators.
const EMU = process.argv.includes("--emu");
const CONFIG_FILE = EMU ? "../test/firebase-config.emu.json" : "../firebase-config.json";
const CONFIG = fs.existsSync(CONFIG_FILE) ? fs.readFileSync(CONFIG_FILE, "utf8") : null;
fs.mkdirSync(OUT, { recursive: true });
// Which rules this build was made with: a fingerprint of firestore.rules, written into the rules' own rulesv check so
// Maintenance's phone can tell when the published rules are older than the app (they're pasted into the console by hand).
const RULES_RE = /v == '[0-9a-f]{12}'; \/\/ RULES-FINGERPRINT/;
const rulesText = fs.readFileSync("../firestore.rules", "utf8");
if (!RULES_RE.test(rulesText)) throw new Error("firestore.rules has lost its rulesv fingerprint line");
const RULES_ID = require("crypto").createHash("sha256").update(rulesText.replace(RULES_RE, "")).digest("hex").slice(0, 12);
const rulesNow = rulesText.replace(RULES_RE, `v == '${RULES_ID}'; // RULES-FINGERPRINT`);
if (rulesNow !== rulesText) fs.writeFileSync("../firestore.rules", rulesNow);
if (CONFIG) require("esbuild").buildSync({ entryPoints: ["live-src.js"], bundle: true, format: "esm", minify: true, target: "es2020", outfile: OUT + "/live.js", define: { __CONFIG__: CONFIG, __EMU__: String(EMU), __RULES__: JSON.stringify(RULES_ID) } });
// The app's own fonts.
fs.mkdirSync(OUT + "/fonts", { recursive: true });
for (const f of fs.readdirSync("fonts")) fs.copyFileSync("fonts/" + f, OUT + "/fonts/" + f);
const FONTS = fs.readdirSync("fonts").filter((f) => f.endsWith(".woff2")).map((f) => `"fonts/${f}"`).join(", ");
// One file per language, fetched the first time a phone picks it: { "English words": "translation" }.
fs.mkdirSync(OUT + "/lang", { recursive: true });
{
  const { langs, words } = JSON.parse(fs.readFileSync("i18n.json", "utf8"));
  langs.forEach(([c], i) => fs.writeFileSync(`${OUT}/lang/${c}.json`, JSON.stringify(Object.fromEntries(Object.entries(words).filter(([, xs]) => xs[i]).map(([en, xs]) => [en, xs[i]])))));
  // Every English line, for a language translated live (lang.js aiWarm).
  fs.writeFileSync(`${OUT}/lang/_keys.json`, JSON.stringify(Object.keys(words)));
}
// A copy of the rules the site can show, so they can be opened on a phone and pasted into the Firebase console.
fs.copyFileSync("../firestore.rules", OUT + "/firestore.rules.txt");

const head = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="description" content="Bar Book: 300+ cocktails with UK 25 and 50 ml specs, step-by-step guides and a cocktail maker, plus a free shift kit for bar teams. Works offline."><meta property="og:title" content="Bar Book"><meta property="og:description" content="Bar Book: 300+ cocktails with UK 25 and 50 ml specs, step-by-step guides and a cocktail maker, plus a free shift kit for bar teams. Works offline."><meta property="og:site_name" content="Bar Book"><meta property="og:image" content="https://rickdsage.github.io/bar-book/og.png?v=3"><meta property="og:image:alt" content="Bar Book: the cocktail app"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:url" content="https://rickdsage.github.io/bar-book/"><meta property="og:type" content="website"><meta name="twitter:card" content="summary_large_image"><meta name="theme-color" content="#15130f"><meta name="apple-mobile-web-app-status-bar-style" content="black"><link rel="manifest" href="manifest.webmanifest"><link rel="apple-touch-icon" href="icon-180.png"><link rel="icon" href="icon-192.png"><style>:root{padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0}img{max-width:100%}[hidden]{display:none!important}</style><script>window.TEAM_SIDE = ${CONFIG ? "true" : "false"};</script></head><body>`;
// Older iPhones (Safari before 16.4, e.g. any phone stuck on iOS 15) can't load a script with a regex lookbehind at all:
// the whole app would open blank. Stop the build instead.
if (/\(\?<[=!]/.test(fs.readFileSync("bar-book-app.html", "utf8"))) throw new Error("A regex lookbehind (?<= or (?<! is in the page: older iPhones can't run it. Rewrite it without one.");
fs.writeFileSync(OUT + "/index.html", head + fs.readFileSync("bar-book-app.html", "utf8").replace("__BUILD_VERSION__", VERSION) + (CONFIG ? `<script type="module" src="live.js"></script>` : "") + "</body></html>");

fs.writeFileSync(OUT + "/manifest.webmanifest", JSON.stringify({
  id: "./", name: "Bar Book", short_name: "Bar Book", description: "300+ cocktails with UK specs and step-by-step guides, a cocktail maker and a free shift kit for bar teams.", orientation: "portrait", start_url: "./", scope: "./", display: "standalone",
  background_color: "#15130f", theme_color: "#15130f",
  icons: [{ src: "icon-192.png", sizes: "192x192", type: "image/png" }, { src: "icon-512.png", sizes: "512x512", type: "image/png" }, { src: "icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }],
}, null, 2));

// Offline first: the app opens from the phone straight away, signal or not, because bars and cellars often have none.
// Each release changes this file, so the phone fetches the new version in the background, stores all of it, then the
// page offers a reload.
fs.writeFileSync(OUT + "/sw.js", `// Bar Book offline support. Version ${VERSION}
const CACHE = "bar-book-${VERSION}";
const CORE = ["./", ${CONFIG ? '"live.js", ' : ""}"manifest.webmanifest", ${FONTS}, "icon-180.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png"];
// Safari refuses to show a page from a response that was redirected, so store a clean copy.
const clean = (res) => (res.redirected ? res.blob().then((b) => new Response(b, { status: 200, headers: res.headers })) : Promise.resolve(res));
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(CORE.map((u) => fetch(u, { cache: "reload" }).then(clean).then((res) => c.put(u, res))))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  // Opening the app (its folder or index.html, with any link's ?… or #…) gets the stored app. Opening any other file
  // straight in the browser (the rules .txt, a language file) goes to the network, so it shows that file, not the app.
  const app = /\\/(index\\.html)?$/.test(url.pathname);
  if (req.mode === "navigate" && !app) return;
  const key = req.mode === "navigate" ? "./" : req;
  e.respondWith(caches.match(key, { ignoreSearch: true }).then((hit) => hit || fetch(req).then(clean).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); }
    return res;
  })));
});
`);

(async () => {
  const font = fs.readFileSync("/mnt/project-files/black-tap-menu/data/fonts/lexend-800.ttf").toString("base64");
  const html = (n) => `<style>@font-face{font-family:L;src:url(data:font/ttf;base64,${font})}html,body{margin:0;width:${n}px;height:${n}px;background:#15130f}</style>
  <svg width="${n}" height="${n}" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
    <rect width="100" height="100" fill="#15130f"/>
    <path d="M24 22 H76 C76 40 64 48 50 48 C36 48 24 40 24 22Z" fill="#e0ad4f"/>
    <path d="M24 22 H76 C76 40 64 48 50 48 C36 48 24 40 24 22Z M50 48 V66 M38 66 H62" stroke="#f4eee4" stroke-width="3.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
    <text x="50" y="88" text-anchor="middle" font-family="L" font-weight="800" font-size="12.5" letter-spacing=".5" fill="#f4eee4">BAR BOOK</text>
  </svg>`;
  const b = await chromium.launch();
  // Link preview card for group chats.
  const og = await b.newPage({ viewport: { width: 1200, height: 630 } });
  await og.setContent(`<style>@font-face{font-family:L;src:url(data:font/ttf;base64,${font})}html,body{margin:0;width:1200px;height:630px;background:#15130f;color:#f4eee4;font-family:L}
    .w{display:flex;align-items:center;gap:70px;padding:0 90px;height:630px}h1{font-size:104px;line-height:.95;margin:0;letter-spacing:1px}h1 span{color:#e0ad4f}p{font-size:34px;color:#b3a998;margin:28px 0 0;font-weight:400}small{display:block;font-size:21px;color:#b3a998;margin-top:40px;letter-spacing:2px;white-space:nowrap}small b{color:#e0ad4f}</style>
    <div class="w"><svg width="300" height="300" viewBox="0 0 100 100"><path d="M24 22 H76 C76 40 64 48 50 48 C36 48 24 40 24 22Z" fill="#e0ad4f"/><path d="M24 22 H76 C76 40 64 48 50 48 C36 48 24 40 24 22Z M50 48 V66 M38 66 H62" stroke="#f4eee4" stroke-width="3.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <div><h1>BAR<br><span>BOOK</span></h1><p>300+ cocktails, step-by-step.<br>UK 25 and 50 ml specs.</p><small>FREE · WORKS OFFLINE · BY <b>CHARLES AGYEI II</b></small></div></div>`);
  await og.waitForTimeout(150); await og.screenshot({ path: `${OUT}/og.png` }); await og.close();
  for (const n of [180, 192, 512]) {
    const p = await b.newPage({ viewport: { width: n, height: n } });
    await p.setContent(html(n)); await p.waitForTimeout(150);
    await p.screenshot({ path: `${OUT}/icon-${n}.png` });
    await p.close();
  }
  // Android crops icons to a circle or squircle, so the maskable icon keeps the art inside the middle 70%.
  const m = await b.newPage({ viewport: { width: 512, height: 512 } });
  await m.setContent(`<style>html,body{margin:0;background:#15130f}div{width:512px;height:512px;display:flex;align-items:center;justify-content:center}</style><div>${html(340).replace(/html,body\{[^}]*\}/, "")}</div>`);
  await m.waitForTimeout(150); await m.screenshot({ path: `${OUT}/icon-maskable-512.png` }); await m.close();
  await b.close();
  console.log("site built", VERSION);
})();
