// Closing photos end to end: shrinking a phone photo, notes, deleting, sending with a report, choosing several from the
// phone's photos, the 8-photo cap, sharing tonight's unsent photos and the handover draft with every phone on that side, who can change what once it's sent, and the 30-day clear-out.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve, resetEmulators, launch, team, attempt, adminWrite, adminGet, part, handOver } from "./helpers.mjs";

let site, browser, dir, big, small;
before(async () => {
  site = await serve(".emusite"); browser = await launch();
  // A noisy 12-megapixel "phone photo" and a tiny one, drawn in the browser.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bar-book-photos-"));
  const g = await browser.newPage();
  const draw = (w, h) => g.evaluate(([w, h]) => {
    const c = document.createElement("canvas"); c.width = w; c.height = h; const x = c.getContext("2d");
    for (let i = 0; i < 4000; i++) { x.fillStyle = `hsl(${Math.random() * 360},70%,${30 + Math.random() * 50}%)`; x.fillRect(Math.random() * w, Math.random() * h, 60 + Math.random() * 300, 60 + Math.random() * 300); }
    // Grain on every pixel, so it compresses about as badly as a real photo.
    const px = x.getImageData(0, 0, w, h);
    for (let i = 0; i < px.data.length; i++) px.data[i] = Math.min(255, Math.max(0, px.data[i] + (Math.random() - 0.5) * 60));
    x.putImageData(px, 0, 0);
    return c.toDataURL("image/jpeg", 0.95);
  }, [w, h]);
  big = path.join(dir, "big.jpg"); small = path.join(dir, "small.jpg");
  fs.writeFileSync(big, Buffer.from((await draw(4032, 3024)).split(",")[1], "base64"));
  fs.writeFileSync(small, Buffer.from((await draw(320, 240)).split(",")[1], "base64"));
  await g.close();
});
after(async () => { await browser.close(); site.close(); fs.rmSync(dir, { recursive: true, force: true }); });

// "Take a photo" is a label for the camera input; the test hands the input a file as the camera would.
const addPhoto = async (p, file, n) => {
  await p.waitForSelector('label[for="ph-in"]');
  await p.setInputFiles("#ph-in", file);
  await p.waitForFunction((n) => draftPhotos().length === n, n, { timeout: 20000 });
};

test("a phone photo is shrunk, noted, sent with the report and locked once sent", async () => {
  await resetEmulators();
  const { O, S, M } = await team(browser, site, [["S", "Sam Staff", "sam", "staff"], ["M", "Mo Manager", "mo", "manager"]]);
  assert.ok(fs.statSync(big).size > 1e6, "the test photo is a few MB");
  await S.click("[data-tab=tally]"); await S.click(".ptabs [data-pane=close]");
  await addPhoto(S, big, 1);
  const data = await S.evaluate(() => draftPhotos()[0].data);
  assert.ok(data.startsWith("data:image/jpeg;base64,") && data.length <= 600000, `stored as a JPEG of ${data.length} characters`);
  // Photos are found by id: one still sending sorts by its estimated time, so the order on screen can change.
  const mine = await S.evaluate(() => draftPhotos()[0].id);
  await addPhoto(S, big, 2);
  await S.fill(`[data-ph-note="${mine}"]`, "Back bar wiped and restocked"); await S.press(`[data-ph-note="${mine}"]`, "Tab");
  await S.waitForFunction((id) => draftPhotos().find((p) => p.id === id).note === "Back bar wiped and restocked", mine);
  await S.click(`[data-ph-del]:not([data-ph-del="${mine}"])`);
  await S.waitForFunction(() => draftPhotos().length === 1);
  // Until it's sent, everyone closing the bar sees the photo and its note, live.
  await O.waitForFunction((id) => draftPhotos().find((p) => p.id === id)?.note === "Back bar wiped and restocked", mine);
  await O.waitForFunction(() => draftPhotos().length === 1);

  await S.click(".ptabs [data-pane=send]"); await handOver(S);
  await S.waitForFunction(() => draftPhotos().length === 0);
  await O.waitForFunction(() => LIVE.reports.length === 1);
  assert.match(await O.evaluate(() => LIVE.reports[0].summary), / · 1 photo$/);
  assert.equal(await O.evaluate(() => LIVE.reports[0].photos), 1);
  await part(O, "reports"); await O.click("#tc-reports details summary"); await O.click("[data-rp-photos]");
  await O.waitForSelector("#tc-reports .sendph img");
  assert.match(await O.$eval("#tc-reports .sendph", (e) => e.innerText), /Back bar wiped and restocked/);

  // After sending, the shift's Send page brings the report's photos. Where the phone can share files (an iPhone can),
  // Copy the words, then Send with photos hands the share sheet the photos alone: an iPhone given both drops the photos
  // (WebKit bug 251500). The share sheet and the clipboard are stood in for here.
  await S.evaluate(() => {
    navigator.canShare = () => true;
    navigator.share = (d) => { window.shared = { text: d.text, files: (d.files || []).map((f) => [f.name, f.type, f.size > 1000]) }; return Promise.resolve(); };
    Object.defineProperty(navigator, "clipboard", { value: { writeText: (t) => { window.copied = t; return Promise.resolve(); } } });
  });
  await S.click(".ptabs [data-pane=close]");
  await S.click("#tally [data-send=shift]");
  await S.waitForSelector("#send .sendph img");
  await S.waitForFunction(() => snd.files?.length === 1 && snd.cards?.length);
  await S.click("#send [data-send-copy]");
  await S.click("#send [data-send-sheet]");
  await S.waitForFunction(() => window.shared);
  const sh = await S.evaluate(() => window.shared);
  assert.equal(sh.text, undefined, "no words with the files: an iPhone would drop the photos");
  assert.deepEqual(sh.files.at(-1), ["photo-1.jpg", "image/jpeg", true], "the photo goes after the words as a picture");
  assert.match(sh.files[0][0], /^Bar-Book-Bar-shift/);
  assert.match(await S.evaluate(() => window.copied), /^\*Bar Book · Bar shift · /, "the words are copied for the caption");
  await S.evaluate(() => closeSheet());

  assert.equal(await attempt(S, (id) => LIVE.api.notePhoto(id, "Changed later"), mine), "permission-denied");
  assert.equal(await attempt(S, (id) => LIVE.api.deletePhoto(id), mine), "permission-denied");
  assert.equal(await attempt(M, (id) => LIVE.api.deletePhoto(id), mine), "permission-denied", "a manager can't delete it inside the 30 days either");
  // Maintenance can: Start again wipes every log after testing (firestore.rules, Start again).
  assert.deepEqual([O.errs, S.errs, M.errs], [[], [], []]);
});

test("photos chosen from the phone go in several at once, and eight is the most for one report", async () => {
  await resetEmulators();
  const { S } = await team(browser, site, [["S", "Sam Staff", "sam", "staff"]]);
  await S.click("[data-tab=tally]"); await S.click(".ptabs [data-pane=close]");
  // Take a photo opens the camera; Choose from your photos opens the phone's photos, several at a time.
  await S.waitForSelector("#tally .addph");
  assert.deepEqual(await S.$$eval("#tally .addph label", (x) => x.map((l) => [l.htmlFor, l.textContent])), [["ph-in", "Take a photo"], ["ph-pick", "Choose from your photos"]]);
  assert.deepEqual(await S.evaluate(() => [document.querySelector("#ph-in").getAttribute("capture"), document.querySelector("#ph-pick").multiple, document.querySelector("#ph-pick").hasAttribute("capture")]), ["environment", true, false]);
  await addPhoto(S, small, 1);
  // Nine chosen with one already taken: seven go in, and it says why the other two didn't.
  await S.setInputFiles("#ph-pick", Array.from({ length: 9 }, (_, i) => ({ name: `IMG_${i}.jpg`, mimeType: "image/jpeg", buffer: fs.readFileSync(small) })));
  await S.waitForFunction(() => draftPhotos().length === 8, null, { timeout: 20000 });
  assert.equal(await S.$eval("#toast", (e) => e.textContent), "8 photos is the most for one report");
  await S.waitForFunction(() => /8 photos is the most for one report/.test(document.querySelector("#tally").innerText));
  assert.equal(await S.locator("#tally .addph").count(), 0, "no buttons for a ninth");
  await S.click(".ptabs [data-pane=send]"); await handOver(S);
  await S.waitForFunction(() => draftPhotos().length === 0 && LIVE.reports.length === 1 && !LIVE.reports[0].pending);
  assert.equal(await S.evaluate(() => LIVE.reports[0].photos), 8);
  assert.deepEqual(S.errs, []);
});

test("a photo isn't lost when a teammate changes a task while the camera is open", async () => {
  await resetEmulators();
  const { O, S } = await team(browser, site, [["S", "Sam Staff", "sam", "staff"]]);
  await S.click("[data-tab=tally]"); await S.click(".ptabs [data-pane=close]");
  await S.waitForSelector('label[for="ph-in"]');
  const camera = await S.$("#ph-in");
  await O.evaluate(() => LIVE.api.setTask("close", 2, itemText("close", 2), "done"));
  await S.waitForFunction(() => LIVE.tasks["close-2"]?.status === "done");
  assert.equal(await camera.evaluate((e) => e.isConnected), true, "the list was redrawn but the camera input is the same one");
  await camera.setInputFiles(small);
  await S.waitForFunction(() => draftPhotos().length === 1, null, { timeout: 20000 });
  assert.deepEqual([O.errs, S.errs], [[], []]);
});

test("photos older than 30 days are cleared when a manager opens the app", async () => {
  await resetEmulators();
  const { O } = await team(browser, site);
  const old = new Date(Date.now() - 40 * 864e5).toISOString(), recent = new Date(Date.now() - 5 * 864e5).toISOString();
  const photo = (at) => ({ data: { stringValue: "data:image/jpeg;base64,AAAA" }, note: { stringValue: "" }, report: { stringValue: "abcdefghijklmnopqrst" }, uid: { stringValue: "someone" }, name: { stringValue: "Sam Staff" }, at: { timestampValue: at } });
  await adminWrite("photos/old1", photo(old)); await adminWrite("photos/new1", photo(recent));
  await O.reload(); await O.evaluate(() => { const t = document.querySelector("#w-team"); if (t) t.open = true; }).then(() => O.click("#w-ok"));
  await O.waitForFunction(() => LIVE.owner);
  for (let i = 0; i < 40 && (await adminGet("photos/old1")).status !== 404; i++) await O.waitForTimeout(250);
  assert.equal((await adminGet("photos/old1")).status, 404, "the 40-day-old photo is gone");
  assert.equal((await adminGet("photos/new1")).status, 200, "the 5-day-old one stays");
  // Maintenance's phone checks the rules match this build: they do here, so no chip. Older rules show a small chip
  // that a tap hides.
  await O.waitForFunction(() => LIVE.rulesOld === false);
  assert.equal(await O.locator("#rules-old").isVisible(), false);
  await O.evaluate(() => { LIVE.rulesOld = true; liveChanged("rules"); });
  assert.equal(await O.locator("#rules-old").isVisible(), true);
  await O.click("#rules-old");
  assert.equal(await O.locator("#rules-old").isVisible(), false);
  assert.deepEqual(O.errs, []);
});

test("tonight's handover draft and unsent photos are the same on every phone closing that side", async () => {
  await resetEmulators();
  const { S, T } = await team(browser, site, [["S", "Sam Staff", "sam", "staff"], ["T", "Tia Staff", "tia", "staff"]]);
  for (const p of [S, T]) { await p.click("[data-tab=tally]"); await p.click(".ptabs [data-pane=close]"); }
  await addPhoto(S, small, 1);
  await T.waitForFunction(() => draftPhotos().length === 1);
  // Tia writes the handover; Sam's phone fills in as she types, and Sam's Closed by shows on hers.
  await T.click(".ptabs [data-pane=send]"); await S.click(".ptabs [data-pane=send]");
  await T.fill("#ho-low", "Limes, mint"); await T.press("#ho-low", "Tab");
  await S.waitForFunction(() => ho.low === "Limes, mint" && document.querySelector("#ho-low").value === "Limes, mint");
  const who = await S.evaluate(() => closers()[0]);
  await S.click(`[data-closer="${who}"]`);
  await T.waitForFunction((n) => closedBy().includes(n), who);
  // The floor has its own.
  await T.evaluate(() => setMode("floor"));
  assert.equal(await T.evaluate(() => [ho.low, closedBy().length, draftPhotos().length].join("|")), "|0|0");
  await T.evaluate(() => setMode("bar"));
  assert.equal(await T.evaluate(() => ho.low), "Limes, mint");
  // Sending takes the shared photo and the draft text, whoever took or wrote them.
  await T.click(".ptabs [data-pane=send]"); await handOver(T);
  await S.waitForFunction(() => LIVE.reports.length === 1 && !LIVE.reports[0].pending && draftPhotos().length === 0);
  const r = await S.evaluate(() => LIVE.reports[0]);
  assert.equal(r.photos, 1); assert.match(r.text, /Limes, mint/);
  assert.deepEqual([S.errs, T.errs], [[], []]);
});

test("unsent photos from an earlier night stay off tonight's report, and ones over two days old are binned", async () => {
  await resetEmulators();
  const { S } = await team(browser, site, [["S", "Sam Staff", "sam", "staff"]]);
  const ago = (h) => new Date(Date.now() - h * 36e5).toISOString();
  const photo = (at) => ({ data: { stringValue: "data:image/jpeg;base64,AAAA" }, note: { stringValue: "" }, report: { nullValue: null }, side: { stringValue: "bar" }, uid: { stringValue: "someone" }, name: { stringValue: "Sam Staff" }, at: { timestampValue: at } });
  await adminWrite("photos/lastnight", photo(ago(30))); await adminWrite("photos/stale", photo(ago(72)));
  await S.waitForFunction(() => LIVE.draftPhotos.some((p) => p.id === "lastnight"));
  assert.equal(await S.evaluate(() => draftPhotos().length), 0, "last night's unsent photo isn't tonight's");
  for (let i = 0; i < 40 && (await adminGet("photos/stale")).status !== 404; i++) await S.waitForTimeout(250);
  assert.equal((await adminGet("photos/stale")).status, 404, "the three-day-old unsent photo is binned");
  assert.equal((await adminGet("photos/lastnight")).status, 200, "last night's stays for now");
  await S.click("[data-tab=tally]"); await S.click(".ptabs [data-pane=close]");
  await addPhoto(S, small, 1);
  assert.deepEqual(S.errs, []);
});
