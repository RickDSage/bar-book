// Live team layer: who is on the team, live messages, the 86 board, tonight's checklists, date labels, restocking,
// closing photos and reports, issues, football, who to call, asks to the seniors, Tell Derek and a copy of everything sent, synced through Firebase.
// Bundled by site.js into live.js. The app script owns the UI; this module fills in LIVE and calls liveChanged().
// Every write here has a matching rule in firestore.rules and a test in test/rules.test.mjs.
//
// Nobody types a login: every phone signs in anonymously and joins by typing the team code, under the first name picked
// on the phone. The server counts every guess at the team code for the whole team (gate and joins in firestore.rules).
// A senior, or the owner (maintenance), then picks their name and unlocks the phone with their own 4 digit code, which
// the server checks and counts too (seniors and pins). The owner's old username and password (underneath, a Firebase
// email/password account with a made-up address) is kept only as the way back in if the owner's code gets locked.
import { initializeApp } from "firebase/app";
import {
  getAuth, connectAuthEmulator, onAuthStateChanged, signInAnonymously,
  signInWithEmailAndPassword, signOut, updatePassword,
} from "firebase/auth";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager, connectFirestoreEmulator, doc, getDoc, setDoc, addDoc, deleteDoc, updateDoc,
  collection, collectionGroup, query, orderBy, limit, onSnapshot, serverTimestamp, writeBatch, where, getDocs, Timestamp,
  terminate, clearIndexedDbPersistence, deleteField, runTransaction, getDocFromServer, waitForPendingWrites,
} from "firebase/firestore";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "firebase/app-check";
import { getAI, getGenerativeModel, GoogleAIBackend, Schema } from "firebase/ai";

const app = initializeApp(__CONFIG__);
const auth = getAuth(app);
// Kept on the phone so the app works with no signal: what it last saw, and every change made with no signal, which
// survives the app being closed and goes in order once there's signal. Shared by every tab of the app on a laptop
// (with one tab only, a second tab would lose the offline copy). Leaving clears it.
const db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
if (__EMU__) {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
}

// The owner's password: 6 characters or more (Firebase's minimum). Team codes are 4 to 8 digits. Seniors' and the owner's
// codes are 4 digits. The rules count guesses at a senior's code: FREE_TRIES, then one every WAIT_MIN minutes, then none
// from MAX_TRIES. Guesses at the team code, counted for everyone together: GATE_FREE, then one every GATE_WAIT minutes,
// then none from GATE_MAX until the owner unlocks joining.
const PASSWORD_MIN = 6, MAX_PHOTOS = 8, FREE_TRIES = 5, MAX_TRIES = 10, WAIT_MIN = 15, MAX_SENIORS = 4;
const GATE_FREE = 10, GATE_WAIT = 5, GATE_MAX = 30, OWNER_ID = "owner";
const TEAM_CODE_RE = /^[0-9]{4,8}$/;
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const hashPin = async (pin, salt) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${pin}:${salt}`)));
// Minutes before this senior's code can be tried again: 0 now, Infinity until the owner resets it.
function waitFor(s, free = FREE_TRIES, max = MAX_TRIES, wait = WAIT_MIN) {
  if (!s || s.tries < free) return 0;
  if (s.tries >= max) return Infinity;
  return Math.max(0, Math.ceil((ms(s.lastTry) + wait * 6e4 - Date.now()) / 6e4));
}
const gateWait = (g) => waitFor(g, GATE_FREE, GATE_MAX, GATE_WAIT);
// The 86 board keys each item by this, and the rules check it the same way.
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const ms = (t) => (t ? t.toMillis() : Date.now());
const err = (msg) => { throw new Error(msg); };
let stop = null, subs = {};
const unsub = (k) => { if (subs[k]) { subs[k](); delete subs[k]; } };
const unsubAll = () => { Object.keys(subs).forEach(unsub); if (stop) { stop(); stop = null; } };
// A listen the rules refuse (a join not confirmed by the server yet) is dropped and retried on the next staff snapshot.
function sub(k, ref, fn, failed) {
  if (subs[k]) return;
  subs[k] = onSnapshot(ref, (snap) => { LIVE.loaded.add(k); fn(snap); }, (e) => { delete subs[k]; failed?.(e); });
}
// Ids go into the page's HTML. The app only ever makes plain ones (letters, digits, dashes), so a record with any other
// id was written some other way and is skipped. The id goes after a record's own fields so a field called id can't
// take its place. Something just written on this phone has no server time yet, so it sorts as newest.
// What Start again wipes: every record the team makes. START_BIG hold photos, so they go in small pages and stay out of the
// backup. START_GROUPS are under shift/{day}. firestore.rules lets only the owner delete these, and nothing else.
const START_WIPE = ["events", "outlog", "out", "restock", "counts", "received", "reports", "photos", "labelPhotos", "drafts", "closes", "issues", "asks", "tells", "sent", "briefSeen", "scores", "signoffs"];
const START_BIG = ["photos", "labelPhotos"], START_GROUPS = ["tasks", "runs", "ticks"];
const plain = (x) => /^[A-Za-z0-9-]+$/.test(x.id);
const rows = (snap) => snap.docs.filter(plain).map((x) => ({ ...x.data(), id: x.id, pending: x.metadata.hasPendingWrites })).sort((a, b) => ms(b.at) - ms(a.at));
const me = () => ({ uid: auth.currentUser.uid, name: LIVE.me, at: serverTimestamp() });

/* ---------- Live translation ----------
   Words the app's own dictionary doesn't have (a new screen, a drink's method, what a guest says, a language with no
   built-in words like Irish) are translated by Google's Gemini through Firebase AI Logic. Firebase only answers phones
   that pass App Check, which needs the venue's reCAPTCHA key: Maintenance pastes it in once (settings/ai) and each phone
   keeps it. The app saves every answer on the phone, so a line is translated once per phone and works offline after.
   Allergy wording never comes from here: the guest screen's allergy card is written by hand. */
const AI_MODEL = "gemini-3.5-flash-lite";
const AI_RULES = `You translate for a busy bar and restaurant in the UK that serves cocktails, beer and food.
Translate every string in the list from the source language into the target language, as a friendly native speaker who works in hospitality would say it: natural, polite, short and exact. Never add, explain or leave anything out.
Keep exactly as written: drink and cocktail names, brand and product names, people's names, numbers, units (ml, cl, g, kg, L, %), emoji, arrows and symbols, and placeholders like {1}, {2}, {a}, {b}, {d}.
"86" means sold out or taken off: keep the number 86 and translate the rest.
Bar words (shake, stir, strain, muddle, garnish, jigger, rim, twist, highball, shot) use the word bartenders in that language really use, which is often the English one.
Allergies, ingredients and anything about safety: translate the exact meaning, never soften it.
If a string is already in the target language, return it unchanged.
Return only a JSON array of strings, the same length and order as the input.`;
let aiModel = null;
function aiStart(key) {
  if (aiModel) return true;
  if (!key) return false;
  initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(key), isTokenAutoRefreshEnabled: true });
  aiModel = getGenerativeModel(getAI(app, { backend: new GoogleAIBackend() }), {
    model: AI_MODEL, systemInstruction: AI_RULES,
    generationConfig: { temperature: 0.2, responseMimeType: "application/json", responseSchema: Schema.array({ items: Schema.string() }) },
  });
  return true;
}
async function translate(texts, to, from = "English") {
  if (!aiModel) err("Live translation isn't set up yet. Maintenance turns it on in More");
  const r = await aiModel.generateContent(`Source language: ${from}\nTarget language: ${to}\nStrings (JSON):\n${JSON.stringify(texts)}`);
  let out; try { out = JSON.parse(r.response.text()); } catch { out = null; }
  if (!Array.isArray(out) || out.length !== texts.length) err("The translation came back incomplete. Try again");
  return out.map((x) => String(x));
}

function listen(uid) {
  unsubAll();
  // Being taken off the team (by the manager, or a new team code) takes effect straight away.
  let seen = false;
  stop = onSnapshot(doc(db, "staff", uid), { includeMetadataChanges: true }, (d) => {
    // A record this phone has seen going away means it was taken off the team. A record that isn't there yet means a
    // phone that has signed in but not joined (or a join still saving): the Join screen asks for the team code.
    if (!d.exists()) {
      if (seen && !d.metadata.fromCache) { liveChanged("removed"); leave(); }
      else if (!d.metadata.hasPendingWrites && LIVE.me) { LIVE.me = null; liveChanged("me"); }
      return;
    }
    if (!d.metadata.hasPendingWrites) seen = true;
    const s = d.data();
    // A senior's code being checked: wait for the server's answer rather than flashing the senior's pages.
    if (d.metadata.hasPendingWrites && s.pin && LIVE.role !== s.role) return;
    LIVE.pin = s.pin || null;
    if (LIVE.me !== s.name || LIVE.role !== s.role) {
      if (LIVE.role && LIVE.role !== s.role) { Object.keys(subs).forEach(unsub); LIVE.loaded.clear(); }
      LIVE.me = s.name; LIVE.username = s.username || null; LIVE.role = s.role;
      LIVE.admin = s.role === "manager" || s.role === "owner"; LIVE.owner = s.role === "owner";
      liveChanged("me");
    }
    if (d.metadata.hasPendingWrites) return;
    // Who is on the team: everyone's phones and the owner and seniors. Used for giving someone a job.
    sub("staff", collection(db, "staff"), (snap) => {
      LIVE.staff = snap.docs.filter(plain).map((x) => ({ name: x.data().name, role: x.data().role, username: x.data().username || null, pin: x.data().pin || null, at: x.data().at || null, uid: x.id })).sort((a, b) => a.name.localeCompare(b.name));
      liveChanged("staff");
    // Only a refusal means this phone is off the team. Anything else (the free plan's daily limit used up, a server
    // hiccup) must not sign the phone out and wipe it: it keeps showing what it last saw and listens again later.
    }, (e) => { if (e?.code === "permission-denied" && !d.metadata.fromCache) { liveChanged("removed"); leave(); } });
    // The seniors, to pick from when unlocking, with how many wrong guesses there have been at each code. A phone
    // unlocked by a senior the owner has since taken off goes back to staff powers (the rules already treat it so).
    sub("seniors", collection(db, "seniors"), (snap) => {
      LIVE.seniors = snap.docs.filter(plain).map((x) => ({ ...x.data({ serverTimestamps: "estimate" }), id: x.id })).sort((a, b) => a.name.localeCompare(b.name));
      if (LIVE.pin && !snap.metadata.fromCache && !LIVE.seniors.some((x) => x.id === LIVE.pin)) LIVE.api.lock().catch(() => {});
      liveChanged("seniors");
    });
    // The manager's versions of the closing lists. A list with none here is the app's standard one.
    sub("lists", collection(db, "lists"), (snap) => {
      LIVE.lists = Object.fromEntries(snap.docs.filter(plain).map((x) => [x.id, { ...x.data({ serverTimestamps: "estimate" }), id: x.id, pending: x.metadata.hasPendingWrites }]));
      liveChanged("lists");
    });
    sub("out", collection(db, "out"), (snap) => {
      LIVE.outInfo = new Map(snap.docs.map((x) => [x.data().itemName, x.data({ serverTimestamps: "estimate" })]));
      LIVE.out = new Set(LIVE.outInfo.keys());
      liveChanged("out");
    });
    sub("outlog", query(collection(db, "outlog"), orderBy("at", "desc"), limit(100)), (snap) => { LIVE.outlog = rows(snap); liveChanged("outlog"); });
    sub("reports", query(collection(db, "reports"), orderBy("at", "desc"), limit(30)), (snap) => { LIVE.reports = rows(snap); liveChanged("reports"); });
    watchDays();
    // Date labels: every item each side dates once it's opened. There are only ever a few dozen.
    sub("labels", collection(db, "labels"), (snap) => { LIVE.labels = rows(snap); liveChanged("labels"); });
    // Items the team has added (Rubicon Mango, fresh strawberries): live ones join the 86 list, restocking, date labels
    // and closing; waiting ones wait for the owner. There are only ever a few dozen.
    sub("items", collection(db, "items"), (snap) => { LIVE.items = rows(snap); liveChanged("items"); });
    // New starter sign-offs: a manager watched someone make a house cocktail to spec. Only ever a few dozen.
    sub("signoffs", collection(db, "signoffs"), (snap) => { LIVE.signoffs = rows(snap); liveChanged("signoffs"); });
    // The stock count's setup (the places in walking order, units, bottle weights: one record a manager changes) and the
    // deliveries logged lately. The count itself is read a day at a time, while the count is open (watchCount).
    sub("countSetup", doc(db, "countSetup", "main"), (d) => { LIVE.countSetup = d.exists() ? d.data() : null; LIVE.countErr = false; watchLow(); liveChanged("countSetup"); },
      (e) => { if (e?.code === "permission-denied") { LIVE.countErr = true; liveChanged("countSetup"); } });
    // Barcodes linked to a line on the count (barcodes/{the barcode's numbers}). Only ever a few hundred.
    sub("codes", collection(db, "barcodes"), (snap) => { LIVE.codes = rows(snap).map((x) => ({ ...x, code: x.id })); LIVE.codesErr = false; liveChanged("codes"); },
      (e) => { if (e?.code === "permission-denied") { LIVE.codesErr = true; liveChanged("codes"); } });
    sub("received", query(collection(db, "received"), orderBy("at", "desc"), limit(300)), (snap) => { LIVE.received = rows(snap); liveChanged("received"); });
    // The day of the latest count, for running low (watchLow).
    sub("countLast", query(collection(db, "counts"), orderBy("day", "desc"), limit(1)), (snap) => { lowLast = snap.docs[0]?.data().day || ""; watchLow(); });
    // Restocking: everything still open, however old, plus the latest few including finished ones. The two can hold the
    // same record a moment apart, so the newer version wins.
    const rs = { open: [], recent: [] };
    const mergeRestock = () => {
      const by = new Map();
      for (const x of [...rs.recent, ...rs.open]) if (!by.has(x.id) || x.v >= by.get(x.id).v) by.set(x.id, x);
      LIVE.restock = [...by.values()].sort((a, b) => ms(b.at) - ms(a.at)); liveChanged("restock");
    };
    sub("restock", query(collection(db, "restock"), where("status", "in", RS_OPEN)), (snap) => { rs.open = rows(snap); mergeRestock(); });
    sub("restock-recent", query(collection(db, "restock"), orderBy("at", "desc"), limit(30)), (snap) => { rs.recent = rows(snap); mergeRestock(); });
    // Tonight's closing photos that aren't on a sent report yet, whoever took them: the phone shows its side's.
    // Unsent ones from a close that was never sent are binned after two days (any phone on the team may), because every
    // phone downloads every unsent photo each time it opens, and that would use up the free plan's monthly download.
    sub("photos", query(collection(db, "photos"), where("report", "==", null)), (snap) => {
      LIVE.draftPhotos = rows(snap).sort((a, b) => ms(a.at) - ms(b.at)); liveChanged("photos");
      if (!snap.metadata.fromCache) binStalePhotos(snap);
    });
    // Tonight's handover drafts, one per side, shared by everyone closing it.
    sub("drafts", query(collection(db, "drafts"), orderBy("at", "desc"), limit(6)), (snap) => {
      LIVE.drafts = rows(snap); liveChanged("drafts");
    });
    // Football: today's games and the ones coming up. Old ones drop off the screen by date.
    sub("fixtures", query(collection(db, "fixtures"), where("day", ">=", ukDay(Date.now() - 864e5)), orderBy("day"), limit(60)), (snap) => { LIVE.fixtures = rows(snap); liveChanged("fixtures"); });
    // Issues: everything still open, however old, plus the latest few including fixed ones.
    const issues = { open: [], recent: [] };
    const mergeIssues = () => { LIVE.issues = [...new Map([...issues.recent, ...issues.open].map((x) => [x.id, x])).values()].sort((a, b) => ms(b.at) - ms(a.at)); liveChanged("issues"); };
    sub("issues", query(collection(db, "issues"), where("status", "in", ["open", "taken"])), (snap) => { issues.open = rows(snap); mergeIssues(); });
    sub("issues-recent", query(collection(db, "issues"), orderBy("at", "desc"), limit(30)), (snap) => { issues.recent = rows(snap); mergeIssues(); });
    // To the manager: the manager and owner read all of them; staff read back their own named ones.
    sub("asks", LIVE.admin ? query(collection(db, "asks"), orderBy("at", "desc"), limit(200)) : query(collection(db, "asks"), where("uid", "==", uid)), (snap) => {
      LIVE.asks = rows(snap); liveChanged("asks");
    });
    // Tell Derek: the owner reads all of them; everyone else reads back their own.
    sub("tells", LIVE.owner ? query(collection(db, "tells"), orderBy("at", "desc"), limit(200)) : query(collection(db, "tells"), where("uid", "==", uid)), (snap) => {
      LIVE.tells = rows(snap); liveChanged("tells");
    });
    // A copy of everything the team sends on WhatsApp, email or print, for the seniors and the owner.
    if (LIVE.admin) sub("sent", query(collection(db, "sent"), orderBy("at", "desc"), limit(150)), (snap) => { LIVE.sent = rows(snap); liveChanged("sent"); });
    // Who has watched tonight's brief, for the managers.
    if (LIVE.admin) subDay("seen", () => query(collection(db, "briefSeen"), where("day", "==", shiftDay())), (snap) => { LIVE.seen = rows(snap); liveChanged("seen"); });
    // Who to call: the venue's own numbers, kept by the manager.
    // The names to pick from, kept by the managers. None saved yet means the app's own list.
    sub("names", doc(db, "settings", "names"), (x) => { LIVE.names = x.exists() ? { mgr: x.data().mgr, bar: x.data().bar, floor: x.data().floor } : null; liveChanged("names"); });
    // Last orders and the day and night times, and the seasonal menus: one record each, kept by the managers.
    sub("venue", doc(db, "settings", "venue"), (x) => { LIVE.venue = x.exists() ? x.data() : null; liveChanged("venue"); });
    sub("season", doc(db, "settings", "season"), (x) => { LIVE.season = x.exists() ? x.data() : null; liveChanged("season"); });
    // Live translation's reCAPTCHA key, pasted in once by Maintenance.
    sub("ai", doc(db, "settings", "ai"), (x) => { LIVE.aiKey = x.exists() ? x.data().key : ""; liveChanged("ai"); });
    // How long each close took lately, for the closing timer's best time.
    sub("closes", query(collection(db, "closes"), orderBy("at", "desc"), limit(60)), (snap) => { LIVE.closes = rows(snap); liveChanged("closes"); });
    sub("contacts", doc(db, "settings", "contacts"), (x) => { LIVE.contacts = x.exists() ? x.data().list : []; liveChanged("contacts"); });
    // The count of wrong team codes, so the owner can see it and unlock joining.
    if (LIVE.owner) sub("gate", doc(db, "gate", "team"), (x) => { LIVE.gate = x.exists() ? x.data({ serverTimestamps: "estimate" }) : { tries: 0 }; liveChanged("gate"); });
    if (LIVE.admin) clearOldPhotos();
    if (LIVE.owner) checkRules();
  }, () => {});
}

// The house photo and how-to video of the drink that's open, kept live while it's open. LIVE.media says which drink
// it's for, so a drink just swiped to shows nothing of the last one's.
let mediaFor = "";
function watchMedia(drink) {
  if (drink === mediaFor && (subs.media || !drink)) return;
  unsub("media"); mediaFor = drink || ""; LIVE.media = null;
  const show = (m) => { LIVE.media = { photo: "", video: "", pending: false, ...m, drink }; liveChanged("media"); };
  if (drink) sub("media", doc(db, "drinkMedia", slug(drink)), (d) => show({ ...d.data({ serverTimestamps: "estimate" }), pending: d.metadata.hasPendingWrites }), () => show());
}

// Quiz night: one game at a time (quiz/live) and its players, listened to only while the Games and drills page is open.
let quizGame = null;
// A refusal or error is kept in LIVE.quizErr and not retried by itself (each try is a read): the page offers Try again.
function watchQuiz(on, retry = false) {
  if (!on) { unsub("quiz"); unsub("quizPlayers"); quizGame = null; LIVE.loaded.delete("quiz"); LIVE.quizErr = null; return; }
  if (retry) LIVE.quizErr = null;
  if (LIVE.quizErr) return;
  sub("quiz", doc(db, "quiz", "live"), (d) => {
    LIVE.quizErr = null;
    LIVE.quiz = d.exists() ? { ...d.data({ serverTimestamps: "estimate" }), pending: d.metadata.hasPendingWrites } : null;
    const g = LIVE.quiz?.game || null;
    if (g !== quizGame) {
      unsub("quizPlayers"); quizGame = g; LIVE.quizPlayers = [];
      if (g) sub("quizPlayers", query(collection(db, "quiz", "live", "players"), where("game", "==", g)), (snap) => {
        LIVE.quizPlayers = snap.docs.map((x) => ({ ...x.data(), uid: x.id })); liveChanged("quizPlayers");
      });
    }
    liveChanged("quiz");
  }, (e) => { LIVE.quizErr = e?.code || "error"; liveChanged("quiz"); });
}
const quizStamp = () => ({ host: auth.currentUser.uid, hostName: LIVE.me, at: serverTimestamp() });

// Leaving, or being taken off the team, wipes this phone's copy of the team's data, then starts the app afresh.
let leaving = false;
async function leave() {
  if (leaving) return;
  leaving = true; unsubAll();
  await signOut(auth).catch(() => {});
  await terminate(db).catch(() => {});
  await clearIndexedDbPersistence(db).catch(() => {});
  location.reload();
}

// Photos live in the database (Firebase Storage needs a paid plan), so the owner's or the manager's phone clears them
// after 30 days to stay free. A day's margin keeps clear of the rule's own 30-day check if this phone's clock is a little out.
const KEEP_DAYS = 30;
async function clearOldPhotos() {
  const cutoff = Timestamp.fromMillis(Date.now() - (KEEP_DAYS + 1) * 864e5);
  const old = await getDocs(query(collection(db, "photos"), where("at", "<", cutoff), limit(100))).catch(() => null);
  if (!old || old.empty) return;
  for (let i = 0; i < old.docs.length; i += 10) {
    const b = writeBatch(db); old.docs.slice(i, i + 10).forEach((d) => b.delete(d.ref)); await b.commit().catch(() => {});
  }
}

const logDef = (x) => ({ item: x.item, kind: x.kind, group: x.group, side: x.side, store: x.store, label: x.label, life: x.life, close: x.close, note: x.note, status: x.status });
// Are the rules published in the Firebase console the ones this version of the app was built with? Only a refusal
// says no; no signal says nothing.
// Asked again each time the app is opened and every 10 minutes, so the warning goes by itself once they're published.
async function checkRules() {
  const old = await getDoc(doc(db, "rulesv", __RULES__)).then(() => false, (e) => (e.code === "permission-denied" ? true : null));
  if (old !== null && old !== LIVE.rulesOld) { LIVE.rulesOld = old; liveChanged("rules"); }
}
const recheckRules = () => { if (LIVE.owner && !document.hidden) checkRules(); };
setInterval(recheckRules, 10 * 6e4);
document.addEventListener("visibilitychange", recheckRules);

const STALE_DAYS = 2, binning = new Set();
function binStalePhotos(snap) {
  const cutoff = Date.now() - STALE_DAYS * 864e5;
  for (const d of snap.docs) {
    const at = d.data().at;
    if (!at || at.toMillis() >= cutoff || binning.has(d.id)) continue;
    binning.add(d.id); deleteDoc(d.ref).catch(() => binning.delete(d.id));
  }
}

const itemDef = (x) => ({ item: x.item, kind: x.kind, group: x.group, side: x.side, store: x.store, label: x.label, life: x.life, close: x.close, note: x.note, found: x.found });
// Listeners tied to the business day start again with the new query when it rolls over at 6am.
const dayKeys = {};
function subDay(k, ref, fn, when = shiftDay()) {
  if (dayKeys[k] === when && subs[k]) return;
  unsub(k); dayKeys[k] = when;
  sub(k, ref(), fn);
}
// Running low: the count lines of only the products a manager gave a running-low level, from the two latest counts,
// live. Two counts, so a count half done tonight doesn't hide what the last full one said. A few dozen reads, not the
// whole count. Firestore takes up to 30 names in one "in", so the names go in 30s.
let lowLast = "", lowSig = "", lowParts = {};
const lowPrev = {};
async function watchLow() {
  if (!LIVE.me) return;
  const items = Object.entries(LIVE.countSetup?.items || {}).filter(([, o]) => +o.low > 0).map(([k]) => k).sort(), d1 = lowLast;
  if (d1 && !(d1 in lowPrev)) {
    lowPrev[d1] = "";
    try { const s = await getDocs(query(collection(db, "counts"), where("day", "<", d1), orderBy("day", "desc"), limit(1))); lowPrev[d1] = s.docs[0]?.data().day || ""; } catch {}
    return watchLow();
  }
  const days = [d1, lowPrev[d1]].filter(Boolean), sig = JSON.stringify([days, items]);
  if (sig === lowSig && (!items.length || !days.length || Object.keys(subs).some((k) => k.startsWith("low:")))) return;
  lowSig = sig; lowParts = {};
  Object.keys(subs).filter((k) => k.startsWith("low:")).forEach(unsub);
  LIVE.lowLines = []; liveChanged("low");
  for (const day of days) for (let i = 0; i < items.length; i += 30) {
    const k = `low:${day}:${i}`;
    sub(k, query(collection(db, "counts"), where("day", "==", day), where("item", "in", items.slice(i, i + 30))), (snap) => { lowParts[k] = rows(snap); LIVE.lowLines = Object.values(lowParts).flat(); liveChanged("low"); });
  }
}
// Tonight's tasks (one record per checklist item), procedures (one per list) and every change to them or to restocking,
// for the business day. A record still saving shows the phone's estimate of the time, and says it's pending.
const byId = (snap) => Object.fromEntries(snap.docs.filter(plain).map((x) => [x.id, { ...x.data({ serverTimestamps: "estimate" }), id: x.id, pending: x.metadata.hasPendingWrites }]));
function watchDays() {
  subDay("tasks", () => collection(db, "shift", shiftDay(), "tasks"), (snap) => { LIVE.tasks = byId(snap); liveChanged("tasks"); });
  subDay("runs", () => collection(db, "shift", shiftDay(), "runs"), (snap) => { LIVE.runs = byId(snap); liveChanged("runs"); });
  subDay("events", () => query(collection(db, "events"), where("day", "==", shiftDay()), limit(2000)), (snap) => { LIVE.events = rows(snap); liveChanged("events"); });
}
setInterval(() => { if (LIVE.me) watchDays(); }, 60000);
// Which side of the venue each list and each restocking destination belongs to, as the rules work it out.
const SIDE = { open: "bar", close: "bar", fset: "floor", fshake: "floor", fclose: "floor" };
const DEST_SIDE = { up: "bar", down: "bar", shakes: "floor", floor: "floor" };
const RS_OPEN = ["asked", "given", "doing", "blocked", "delivered"];
const joinErr = (e) => err(e.message?.startsWith("Wrong") || e.message?.startsWith("Too many") || e.message?.startsWith("Joining is locked") ? e.message
  : ["auth/operation-not-allowed", "auth/admin-restricted-operation"].includes(e.code) ? "Joining isn't switched on yet in Firebase (Anonymous sign-in)" : "Couldn't join. Check your signal and try again");
const gateSay = (w) => (w === Infinity ? `Joining is locked after ${GATE_MAX} wrong team codes. Ask maintenance to unlock it` : `Too many wrong team codes. Try again in ${w} min`);
// One counted guess at the team code, then the join it allows. Two writes, because a refused write leaves no trace: the
// first saves the guess and counts it (in a transaction, so two phones joining at once both get counted), the second
// is only allowed for the latest counted guess and sets the count back to 0. If another phone guessed in between, this
// phone's guess is no longer the latest, so it tries again.
async function joinTeam(code, name, extra = {}) {
  const uid = auth.currentUser.uid, gate = doc(db, "gate", "team");
  for (let round = 0; round < 3; round++) {
    const n = await runTransaction(db, async (t) => {
      const g = await t.get(gate), cur = g.exists() ? g.data() : { tries: 0 }, w = gateWait(cur);
      if (w) err(gateSay(w));
      t.set(doc(db, "joins", uid), { guess: code, n: cur.tries + 1, at: serverTimestamp() });
      t.set(gate, { tries: cur.tries + 1, lastTry: serverTimestamp() });
      return cur.tries + 1;
    });
    const b = writeBatch(db);
    b.set(doc(db, "staff", uid), { name, role: "staff", code, at: serverTimestamp(), ...extra });
    b.set(gate, { tries: 0, lastTry: serverTimestamp() });
    try { await b.commit(); await deleteDoc(doc(db, "joins", uid)).catch(() => {}); return; }
    catch (e) {
      if (e.code !== "permission-denied") throw e;
      const now = await getDoc(gate);
      if (now.exists() && now.data().tries === n) {
        const left = GATE_FREE - n;
        err(n >= GATE_MAX ? gateSay(Infinity) : left > 0 ? `Wrong team code. ${left} more tries before it slows down` : `Wrong team code. Next try in ${GATE_WAIT} min`);
      }
    }
  }
  err("Couldn't join. Try again in a moment");
}

LIVE.api = {
  // A staff phone: signs in anonymously if it hasn't yet, then joins (or changes its name) with the team code.
  // A phone already on the team with this code only changes its name, with no guess counted. If that's refused (the
  // team has a new code since), it joins with a counted guess.
  async join(code, name) {
    if (!TEAM_CODE_RE.test(code)) err("The team code is 4 to 8 numbers");
    if (!auth.currentUser) await signInAnonymously(auth).catch(joinErr);
    if (LIVE.role === "staff") {
      const renamed = await setDoc(doc(db, "staff", auth.currentUser.uid), { name, role: "staff", code, at: serverTimestamp() }).then(() => true, (e) => (e.code === "permission-denied" ? false : joinErr(e)));
      if (renamed) return;
    }
    await joinTeam(code, name).catch(joinErr);
  },
  gateWait,
  // Setting up a new team: only on a project with no owner and no team code yet. This phone becomes the owner
  // (maintenance) with its own code, and the team code is set, in one write. The rules refuse it once a team exists.
  async createTeam(name, code, pin) {
    if (!TEAM_CODE_RE.test(code)) err("The team code is 4 to 8 numbers");
    if (!/^[0-9]{4}$/.test(pin)) err("Your own code is 4 numbers");
    if (!auth.currentUser) await signInAnonymously(auth).catch(joinErr);
    const uid = auth.currentUser.uid, salt = hex(crypto.getRandomValues(new Uint8Array(16)).buffer), b = writeBatch(db);
    b.set(doc(db, "config", "team"), { code });
    b.set(doc(db, "seniors", OWNER_ID), { name, tries: 0, lastTry: serverTimestamp() });
    b.set(doc(db, "pins", OWNER_ID), { salt, hash: await hashPin(pin, salt) });
    b.set(doc(db, "staff", uid), { name, role: "owner", code, at: serverTimestamp(), pin: OWNER_ID });
    await b.commit().catch((e) => err(e.code === "permission-denied" ? "This Bar Book already has a team. Ask its maintenance person for the team code" : "Couldn't set up the team. Check your signal and try again"));
  },
  // The owner unlocks joining after too many wrong team codes, or gives the team a new code. A new code takes every
  // phone off the team, this one too unless it's the password login.
  unlockJoining: () => setDoc(doc(db, "gate", "team"), { tries: 0, lastTry: serverTimestamp() }),
  setTeamCode(code) {
    if (!TEAM_CODE_RE.test(code)) err("The team code is 4 to 8 numbers");
    const b = writeBatch(db);
    b.set(doc(db, "config", "team"), { code });
    b.set(doc(db, "gate", "team"), { tries: 0, lastTry: serverTimestamp() });
    return b.commit();
  },
  // The owner.
  async login(username, password) {
    const u = await getDoc(doc(db, "usernames", username)).catch(() => err("Could not log in. Check your signal"));
    if (!u.exists()) err("Wrong username or password");
    // After many wrong tries Firebase locks the login for a while. Calling that a wrong password would send people round in circles.
    if (auth.currentUser?.isAnonymous) await deleteDoc(doc(db, "staff", auth.currentUser.uid)).catch(() => {});
    await signInWithEmailAndPassword(auth, u.data().email, password).catch((e) => err(e.code === "auth/too-many-requests" ? "Too many wrong tries. Wait a few minutes, then try again"
      : e.code === "auth/network-request-failed" ? "Could not log in. Check your signal" : "Wrong username or password"));
  },
  // Leaving the team on this phone. A staff phone's record goes too.
  async leave() {
    if (auth.currentUser?.isAnonymous) await deleteDoc(doc(db, "staff", auth.currentUser.uid)).catch(() => {});
    liveChanged("left");
    return leave();
  },
  changePassword: (pw) => updatePassword(auth.currentUser, pw),
  // A senior unlocks this phone with their code. Two writes, because a refused write leaves no trace: the first saves
  // the guess and counts it, the second is only allowed if that counted guess matches.
  async unlock(id, guess) {
    const s = LIVE.seniors.find((x) => x.id === id), uid = auth.currentUser.uid;
    if (!s) err("Pick your name");
    const wait = waitFor(s);
    if (wait === Infinity) err(`Locked after ${MAX_TRIES} wrong codes. Ask maintenance to unlock it`);
    if (wait) err(`Too many wrong codes. Try again in ${wait} min`);
    const n = s.tries + 1, a = writeBatch(db);
    a.set(doc(db, "unlocks", uid), { id, guess, n, at: serverTimestamp() });
    a.update(doc(db, "seniors", id), { tries: n, lastTry: serverTimestamp() });
    await a.commit().catch(() => err("Couldn't check the code. Check your signal and try again"));
    const b = writeBatch(db);
    b.update(doc(db, "staff", uid), { name: s.name, role: id === OWNER_ID ? "owner" : "manager", pin: id, at: serverTimestamp() });
    b.update(doc(db, "seniors", id), { tries: 0, lastTry: serverTimestamp() });
    await b.commit().catch(() => err(n >= MAX_TRIES ? `Wrong code. Now locked: ask maintenance to unlock it`
      : n >= FREE_TRIES ? `Wrong code. Next try in ${WAIT_MIN} min` : `Wrong code. ${FREE_TRIES - n} more before it slows down`));
    await deleteDoc(doc(db, "unlocks", uid)).catch(() => {});
  },
  // Back to staff powers on this phone, under the name given (the phone's own first name).
  lock: (name) => updateDoc(doc(db, "staff", auth.currentUser.uid), { name: name || LIVE.me, role: "staff", pin: deleteField(), at: serverTimestamp() }),
  waitFor,
  // The owner adds a senior or gives one a new code. Each senior's code must differ from the others', so a code says
  // whose it is; the owner's phone checks that against the other hashes (only the owner can read them).
  // The owner's own code is kept the same way under the id "owner".
  async setSenior(name, pin, given) {
    const id = given || slug(name);
    if (!id || id.length > 30) err("Put in a first name");
    if (id === OWNER_ID && given !== OWNER_ID) err("Pick a different name");
    const managers = LIVE.seniors.filter((x) => x.id !== OWNER_ID);
    if (id !== OWNER_ID && !managers.some((x) => x.id === id) && managers.length >= MAX_SENIORS) err(`Up to ${MAX_SENIORS} managers. Take one off first`);
    const others = (await getDocs(collection(db, "pins"))).docs.filter((x) => x.id !== id);
    for (const o of others) if ((await hashPin(pin, o.data().salt)) === o.data().hash) err("Another manager has that code. Pick a different one");
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)).buffer), b = writeBatch(db);
    b.set(doc(db, "seniors", id), { name, tries: 0, lastTry: serverTimestamp() });
    b.set(doc(db, "pins", id), { salt, hash: await hashPin(pin, salt) });
    return b.commit();
  },
  // The setup check: does this code match the one saved for this person? Only the owner can read the hashes, and
  // nothing is counted or unlocked: it's checked on the owner's phone.
  async checkPin(id, pin) {
    const p = await getDoc(doc(db, "pins", id));
    return p.exists() && (await hashPin(pin, p.data().salt)) === p.data().hash;
  },
  resetTries: (id) => updateDoc(doc(db, "seniors", id), { tries: 0, lastTry: serverTimestamp() }),
  // Takes a senior off: their code stops working and every phone they unlocked goes back to staff powers.
  dropSenior(id) {
    const b = writeBatch(db);
    b.delete(doc(db, "seniors", id)); b.delete(doc(db, "pins", id));
    return b.commit();
  },
  // Takes a phone off the team. What they wrote keeps their name. An old password login goes with its username.
  remove(person) {
    const b = writeBatch(db);
    if (person.username) b.delete(doc(db, "usernames", person.username));
    b.delete(doc(db, "staff", person.uid));
    return b.commit();
  },
  // Live messages. side: all, bar or floor. level: urgent, asap or info.
  // To the manager. An anonymous one holds no name and no device id.
  ask: (a) => addDoc(collection(db, "asks"), { kind: a.kind, text: a.text, when: a.when, anon: a.anon, status: "new", ...(a.anon ? { at: serverTimestamp() } : me()) }),
  answer: (id, status, reply = "") => updateDoc(doc(db, "asks", id), { status, reply, by: LIVE.me, byAt: serverTimestamp() }),
  dropAsk: (id) => deleteDoc(doc(db, "asks", id)),
  tell: (kind, text) => addDoc(collection(db, "tells"), { kind, text, status: "new", ...me() }),
  tellDone: (id) => updateDoc(doc(db, "tells", id), { status: "done" }),
  dropTell: (id) => deleteDoc(doc(db, "tells", id)),
  logSent: (k, what, text, anon) => addDoc(collection(db, "sent"), anon ? { k, what, text, anon: true, at: serverTimestamp() } : { k, what, text, ...me() }),
  // The manager's version of a list: its items, the id the next new item gets, and a copy in the list's history, in
  // one write. The version goes up by one, so a save made from an old copy is refused instead of overwriting.
  saveList(key, items, next) {
    const v = (LIVE.lists[key]?.v || 0) + 1, x = { items, next, v, ...me() }, b = writeBatch(db);
    b.set(doc(db, "lists", key), x);
    b.set(doc(db, "listlog", `${key}-${v}`), { list: key, ...x });
    return b.commit();
  },
  // Every saved version of a list, newest first, read once when the manager opens its history.
  listHistory: (key) => getDocs(query(collection(db, "listlog"), where("list", "==", key))).then((s) => rows(s).sort((a, b) => b.v - a.v)),
  // The report and its photos go in one write, so the photos can't end up on the wrong report.
  sendReport(side, text, summary, draft) {
    const b = writeBatch(db), ref = doc(collection(db, "reports")), photos = draft.slice(0, MAX_PHOTOS);
    b.set(ref, { side, text, summary, photos: photos.length, ...me() });
    photos.forEach((p) => b.update(doc(db, "photos", p.id), { report: ref.id }));
    return b.commit();
  },
  // A change to one of tonight's tasks: to is todo, doing, done, blocked or cancelled (not needed), or give is someone
  // ({name, uid}, or null for nobody) to give it to without changing where it's up to. The task and its event go in one
  // write. Each change raises the version by one, so a change made from an old copy (two phones at once, or a phone
  // that was offline) is refused instead of overwriting the newer one, and a retried write can't add a second event.
  setTask(list, item, label, to, { note, give } = {}) {
    const day = shiftDay(), id = `${list}-${item}`, cur = LIVE.tasks[id], v = (cur?.v || 0) + 1, from = cur?.status || "todo";
    note ??= give === undefined ? "" : cur?.note || "";
    const who = give === undefined ? cur?.who ?? null : give?.name ?? null, whoUid = give === undefined ? cur?.whoUid ?? null : give?.uid ?? null;
    const status = give === undefined ? to : from, b = writeBatch(db);
    b.set(doc(db, "shift", day, "tasks", id), { list, item, status, who, whoUid, note, v, ...me() });
    b.set(doc(db, "events", `t-${day}-${id}-${v}`), { kind: "task", day, list, item, label, area: SIDE[list], from, to: status, who, note, v, ...me() });
    return b.commit();
  },
  // A procedure (one list, tonight): started, then finished. done and required are counted from tonight's tasks.
  setRun(list, label, to, done, required, note = "") {
    const day = shiftDay(), cur = LIVE.runs[list], v = (cur?.v || 0) + 1, from = cur?.status || "todo", b = writeBatch(db);
    b.set(doc(db, "shift", day, "runs", list), { list, status: to, done, required, note, v, ...me() });
    b.set(doc(db, "events", `r-${day}-${list}-${v}`), { kind: "run", day, list, label, area: SIDE[list], from, to, done, required, note, v, ...me() });
    return b.commit();
  },
  // A date label: added, edited or removed (item, side, life and on say what it is), or opened, changed or binned
  // (useBy is the date written on it). Opening and changing date it today and put this person's name on it. The label
  // and its event go in one write, and the version goes up by one, so a change made from an old copy is refused.
  // found: one found open with no label, dated by a manager to the day it was opened (openedOn), with a note saying how
  // they know. station is where on its side it lives (Shake station, Garnish station); old labels have none.
  label(x, act, { item, side, life, on, useBy, station, openedOn, note = "" } = {}) {
    const day = shiftDay(), add = act === "added", ref = add ? doc(collection(db, "labels")) : doc(db, "labels", x.id), v = add ? 1 : x.v + 1;
    const def = add || act === "edited" ? { item, side, life, on, station: station || "" } : { item: x.item, side: x.side, life: x.life, on: x.on, station: x.station || "" };
    const open = act === "opened" || act === "changed" || act === "found", shut = add || act === "binned", keep = (k) => (shut ? null : x[k]);
    const now = act === "removed" ? null : {
      ...def, state: open ? "open" : shut ? "none" : x.state, openedOn: act === "found" ? openedOn : open ? day : keep("openedOn"), useBy: open ? useBy : keep("useBy"),
      openedBy: open ? LIVE.me : keep("openedBy"), openedUid: open ? auth.currentUser.uid : keep("openedUid"), act, v, ...me(),
    };
    const b = writeBatch(db);
    if (now) b.set(ref, now); else b.delete(ref);
    b.set(doc(db, "events", `l-${ref.id}-${v}`), { kind: "label", day, ref: ref.id, label: def.item, area: def.side, act, life: def.life, on: def.on,
      useBy: now ? now.useBy : null, was: add ? null : x.useBy, note: act === "found" ? note : "", v, ...me() });
    return b.commit();
  },
  // A photo of the pack or the label, kept with the date label as a record: the latest one only.
  labelPhoto: (x, data) => setDoc(doc(db, "labelPhotos", x.id), { data, label: x.item, ...me() }),
  loadLabelPhoto: (id) => getDoc(doc(db, "labelPhotos", id)).then((d) => (d.exists() ? d.data() : null)),
  // Every change to one date label, oldest first, read when someone opens its history.
  eventsOf: (id, kind) => getDocs(query(collection(db, "events"), where("ref", "==", id))).then((s) => rows(s).filter((e) => e.kind === kind).sort((a, b) => a.v - b.v)),
  askRestock({ item, qty, unit, dest, detail }) {
    const day = shiftDay(), ref = doc(collection(db, "restock")), b = writeBatch(db);
    b.set(ref, { item, qty, unit, dest, detail, day, status: "asked", who: null, whoUid: null, moved: null, got: null, note: "", v: 1, askedBy: LIVE.me, askedUid: auth.currentUser.uid, askedAt: serverTimestamp(), ...me() });
    b.set(doc(db, "events", `s-${ref.id}-1`), { kind: "restock", day, ref: ref.id, label: item, area: DEST_SIDE[dest], from: "new", to: "asked", who: null, qty, unit, dest, note: "", v: 1, ...me() });
    return b.commit();
  },
  // to: given (to give, {name, uid}), doing (taken on by this person), delivered (moved: how much was brought up),
  // received (got: how much arrived), unavailable, blocked, cancelled, or asked (back to waiting, which clears who has
  // it and the amounts).
  moveRestock(r, to, { note = "", give, moved, got } = {}) {
    const v = r.v + 1, back = to === "asked";
    const p = to === "given" ? give : to === "doing" ? { name: LIVE.me, uid: auth.currentUser.uid } : back ? null : { name: r.who, uid: r.whoUid };
    const m = to === "delivered" ? moved : back ? null : r.moved, g = to === "received" ? got : back ? null : r.got, b = writeBatch(db);
    b.update(doc(db, "restock", r.id), { status: to, who: p?.name ?? null, whoUid: p?.uid ?? null, moved: m, got: g, note, v, ...me() });
    b.set(doc(db, "events", `s-${r.id}-${v}`), { kind: "restock", day: shiftDay(), ref: r.id, label: r.item, area: DEST_SIDE[r.dest], from: r.status, to, who: p?.name ?? null,
      qty: to === "delivered" ? m : to === "received" ? g : null, unit: r.unit, dest: r.dest, note, v, ...me() });
    return b.commit();
  },
  // Log it: one line in tonight's day log (events), with the name and the time. what is note, told, low, open or next.
  logIt: (side, what, label) => setDoc(doc(db, "events", `g-${doc(collection(db, "events")).id}`), { kind: "log", day: shiftDay(), area: side, what, label, note: "", ...me() }),
  // Its writer or a manager can take one off.
  dropLog: (id) => deleteDoc(doc(db, "events", id)),
  briefSeen: (side) => setDoc(doc(db, "briefSeen", `${shiftDay()}--${auth.currentUser.uid}`), { day: shiftDay(), side, ...me() }),
  addPhoto: (data, side) => addDoc(collection(db, "photos"), { data, note: "", report: null, side, ...me() }),
  saveDraft: (side, x) => { const day = shiftDay(); return setDoc(doc(db, "drafts", `${day}-${side}`), { day, side, ...x, ...me() }); },
  dropDraft: (side) => deleteDoc(doc(db, "drafts", `${shiftDay()}-${side}`)),
  notePhoto: (id, note) => updateDoc(doc(db, "photos", id), { note }),
  deletePhoto: (id) => deleteDoc(doc(db, "photos", id)),
  // A handover and its photos go in one write: whoever sent it, or a manager (the rules check the same).
  async deleteReport(id) {
    const ps = await getDocs(query(collection(db, "photos"), where("report", "==", id)));
    const b = writeBatch(db);
    ps.docs.forEach((x) => b.delete(x.ref)); b.delete(doc(db, "reports", id));
    return b.commit();
  },
  loadPhotos: (reportId) => getDocs(query(collection(db, "photos"), where("report", "==", reportId))).then((s) => s.docs.filter(plain).map((x) => ({ ...x.data(), id: x.id })).sort((a, b) => ms(a.at) - ms(b.at))),
  KEEP_DAYS,
  // The board and its log change in one write. Back in stock writes "{the 86's log id}-back", so the two always match.
  set86(name, on) {
    const item = slug(name), ref = doc(db, "out", item), b = writeBatch(db);
    if (on) {
      const log = doc(collection(db, "outlog"));
      b.set(ref, { itemName: name, log: log.id, ...me() });
      b.set(log, { item, itemName: name, action: "out", ...me() });
    } else {
      const now = LIVE.outInfo.get(name);
      if (!now) return Promise.reject(new Error("It isn't on the 86 list"));
      b.delete(ref);
      b.set(doc(db, "outlog", now.log + "-back"), { item, itemName: name, action: "back", ...me() });
    }
    return b.commit();
  },
  // An item the team adds: the owner's go live, everyone else's wait for the owner. Approving or changing one keeps who
  // added it.
  // Every add, change, approval or removal writes its entry in itemlog in the same write, so each item keeps its history
  // and an earlier version can be put back (restore: the owner, from Change history).
  addItem: (x, live, act = "added") => {
    const ref = doc(collection(db, "items")), log = doc(collection(db, "itemlog")), b = writeBatch(db), status = live ? "live" : "waiting";
    b.set(ref, { ...itemDef(x), status, addedBy: LIVE.me, addedUid: auth.currentUser.uid, log: log.id, ...me() });
    b.set(log, { ref: ref.id, act, def: logDef({ ...x, status }), ...me() });
    return b.commit();
  },
  saveItem: (x, f, act) => {
    const log = doc(collection(db, "itemlog")), b = writeBatch(db);
    b.set(doc(db, "items", x.id), { ...itemDef(f), status: "live", addedBy: x.addedBy, addedUid: x.addedUid, log: log.id, ...me() });
    b.set(log, { ref: x.id, act: act || (x.status === "waiting" ? "approved" : "changed"), def: logDef({ ...f, status: "live" }), ...me() });
    return b.commit();
  },
  dropItem: (id) => {
    const x = LIVE.items.find((i) => i.id === id), b = writeBatch(db);
    if (!x) return Promise.reject(new Error("It isn't on the list"));
    b.delete(doc(db, "items", id));
    b.set(doc(db, "itemlog", `${id}-gone`), { ref: id, act: "removed", def: logDef(x), ...me() });
    return b.commit();
  },
  // The latest changes to the items the team added, newest first (managers and the owner).
  itemLog: () => getDocs(query(collection(db, "itemlog"), orderBy("at", "desc"), limit(100))).then(rows),
  // Training. Tonight's quiz counts once a night on each phone (a second write is refused), so its id is fixed.
  score(kind, score, of, secs = null) {
    const day = shiftDay(), x = { kind, day, score, of, secs, ...me() };
    return kind === "night" ? setDoc(doc(db, "scores", `night-${day}-${auth.currentUser.uid}`), x) : addDoc(collection(db, "scores"), x);
  },
  // Everyone's scores since a time (managers), or this phone's own.
  scores: (since) => getDocs(query(collection(db, "scores"), where("at", ">=", Timestamp.fromMillis(since)), limit(2000))).then(rows),
  myScores: () => getDocs(query(collection(db, "scores"), where("uid", "==", auth.currentUser.uid))).then(rows),
  signOff: (person, drink) => setDoc(doc(db, "signoffs", `${slug(person)}--${slug(drink)}`), { person, drink, ...me() }),
  unSign: (person, drink) => deleteDoc(doc(db, "signoffs", `${slug(person)}--${slug(drink)}`)),
  // What happened to every date label on these business days, read a day at a time.
  labelDays: (days) => Promise.all(days.map((d) => getDocs(query(collection(db, "events"), where("day", "==", d), where("kind", "==", "label"))).then(rows))).then((xs) => xs.flat()),
  // A night's procedures, and its tasks, for the weekly summary.
  runsOn: (day) => getDocs(collection(db, "shift", day, "runs")).then(byId),
  tasksOn: (day) => getDocs(collection(db, "shift", day, "tasks")).then(byId),
  outlogSince: (since) => getDocs(query(collection(db, "outlog"), where("at", ">=", Timestamp.fromMillis(since)), limit(1000))).then(rows),
  // Pilot results: everything the team did on these business days (a day at a time), and the reports sent since a time.
  eventsOn: (days) => Promise.all(days.map((d) => getDocs(query(collection(db, "events"), where("day", "==", d), limit(2000))).then(rows))).then((xs) => xs.flat()),
  reportsSince: (since) => getDocs(query(collection(db, "reports"), where("at", ">=", Timestamp.fromMillis(since)), limit(500))).then(rows),
  // Export (managers): a collection between two times, or between two business days, read once when asked for.
  between: (c, from, to, n) => getDocs(query(collection(db, c), where("at", ">=", Timestamp.fromMillis(from)), where("at", "<", Timestamp.fromMillis(to)), limit(n))).then(rows),
  daysOf: (c, from, to, n) => getDocs(query(collection(db, c), where("day", ">=", from), where("day", "<=", to), limit(n))).then(rows),
  // Backup: everything Bar Book keeps for the team, read once. Photos stay out (they are big, and kept 30 days).
  async backup() {
    const all = (c, q) => getDocs(q || collection(db, c)).then((s) => s.docs.filter(plain).map((x) => ({ id: x.id, ...x.data() }))).catch(() => []);
    const one = (c, id) => getDoc(doc(db, c, id)).then((d) => (d.exists() ? d.data() : null)).catch(() => null);
    const since = Timestamp.fromMillis(Date.now() - 31 * 864e5);
    const media = await all("drinkMedia");
    return {
      lists: await all("lists"), listlog: await all("listlog"), labels: await all("labels"), items: await all("items"), itemlog: await all("itemlog"),
      names: await one("settings", "names"), contacts: await one("settings", "contacts"), fixtures: await all("fixtures"),
      drinkMedia: media.map(({ photo, ...m }) => ({ ...m, photo: photo ? "yes" : "" })), signoffs: await all("signoffs"),
      scores: await all("scores", query(collection(db, "scores"), where("at", ">=", since), limit(2000))),
      reports: await all("reports", query(collection(db, "reports"), orderBy("at", "desc"), limit(200))),
      outlog: await all("outlog", query(collection(db, "outlog"), where("at", ">=", since), limit(2000))),
      issues: await all("issues", query(collection(db, "issues"), orderBy("at", "desc"), limit(300))),
    };
  },
  // Start again (the owner only): Save everything first, then wipe it. backupAll is backup() plus every record the wipe
  // removes, with no date limits (photos left out: too big, and they go for good). startAgain bins any open date label,
  // then deletes every record in START_WIPE and every night's tasks, procedures and old ticks, in pages, waiting for the
  // server each time. Kept: the team and its codes, the lists, the date labels themselves, items and their history,
  // barcodes, the count setup and its reference photos, drink photos and videos, settings and the football.
  async backupAll() {
    const all = (c) => getDocs(c).then((s) => s.docs.map((x) => ({ id: x.id, path: x.ref.path, ...x.data() })));
    const out = { ...(await LIVE.api.backup()) };
    for (const c of START_WIPE) if (!START_BIG.includes(c)) out[c] = await all(collection(db, c));
    for (const g of START_GROUPS) out[`shift-${g}`] = await all(collectionGroup(db, g));
    return out;
  },
  async startAgain(step = () => {}) {
    let n = 0;
    const open = await getDocs(query(collection(db, "labels"), where("state", "==", "open")));
    for (const d of open.docs) { await LIVE.api.label({ id: d.id, ...d.data() }, "binned"); step(++n); }
    const wipe = async (q) => {
      for (;;) {
        const s = await getDocs(q);
        if (s.empty) return;
        const b = writeBatch(db); s.docs.forEach((d) => b.delete(d.ref)); await b.commit();
        n += s.size; step(n);
      }
    };
    for (const c of START_WIPE) await wipe(query(collection(db, c), limit(START_BIG.includes(c) ? 20 : 400)));
    for (const g of START_GROUPS) await wipe(query(collectionGroup(db, g), limit(400)));
    return n;
  },
  // Health check: how long the server takes to answer, and whether everything this phone saved has reached it.
  async ping() {
    const t = performance.now();
    await getDocFromServer(doc(db, "staff", auth.currentUser.uid));
    return Math.round(performance.now() - t);
  },
  // Resolves once every change waiting on this phone has reached the server, including ones saved before it was closed.
  queued: () => waitForPendingWrites(db),
  synced: (ms = 4000) => Promise.race([waitForPendingWrites(db).then(() => true), new Promise((ok) => setTimeout(() => ok(false), ms))]),
  // Stock count: one record per product and place for the day, saved on every tap under who counted it.
  watchCount(day) {
    if (!LIVE.me) return;
    subDay("counts", () => query(collection(db, "counts"), where("day", "==", day), limit(2000)), (snap) => { LIVE.counts = rows(snap); LIVE.countDay = day; liveChanged("count"); }, day);
  },
  countLine: (id, x) => setDoc(doc(db, "counts", id), { day: x.day, area: x.area, item: x.item, unit: x.unit, full: x.full, open: x.open, ...me() }),
  dropCountLine: (id) => deleteDoc(doc(db, "counts", id)),
  saveCountSetup: (x) => setDoc(doc(db, "countSetup", "main"), { areas: x.areas, items: x.items, order: x.order, ...me() }),
  addReceived: (x) => addDoc(collection(db, "received"), { day: x.day, item: x.item, unit: x.unit, qty: x.qty, ...me() }),
  dropReceived: (id) => deleteDoc(doc(db, "received", id)),
  // A barcode linked to a product on the count. ok: checked by a manager.
  linkCode: (code, item, ok) => setDoc(doc(db, "barcodes", code), { item, ok, ...me() }),
  dropCode: (code) => deleteDoc(doc(db, "barcodes", code)),
  // A photo of a sealed bottle, kept once per product, to compare the open one against by eye.
  countPhoto: (id, item, data) => setDoc(doc(db, "countPhotos", id), { item, data, ...me() }),
  loadCountPhoto: (id) => getDoc(doc(db, "countPhotos", id)).then((d) => (d.exists() ? d.data() : null)),
  // The count before a day: its day and every line of it, for Same as last time. Read once.
  async prevCount(day) {
    const last = await getDocs(query(collection(db, "counts"), where("day", "<", day), orderBy("day", "desc"), limit(1)));
    const d = last.docs[0]?.data().day; if (!d) return { day: "", lines: [] };
    const all = await getDocs(query(collection(db, "counts"), where("day", "==", d), limit(2000)));
    return { day: d, lines: all.docs.filter(plain).map((x) => x.data()) };
  },
  // The counts and deliveries of the last 90 days up to a day, for usage between counts. Read once, when asked for.
  async countHistory(day) {
    const from = new Date(Date.parse(day) - 90 * 864e5).toISOString().slice(0, 10), plainDocs = (snap) => snap.docs.filter(plain).map((x) => ({ ...x.data(), id: x.id }));
    const [c, r] = await Promise.all([getDocs(query(collection(db, "counts"), where("day", ">=", from), where("day", "<=", day), limit(6000))),
      getDocs(query(collection(db, "received"), where("day", ">=", from), where("day", "<=", day), limit(2000)))]);
    return { lines: plainDocs(c), received: plainDocs(r) };
  },
  addFixture: (x) => addDoc(collection(db, "fixtures"), { day: x.day, ko: x.ko, home: x.home, away: x.away, comp: x.comp, channel: x.channel, screen: x.screen, ...me() }),
  dropFixture: (id) => deleteDoc(doc(db, "fixtures", id)),
  // Issues: raise, take on (or give to someone), mark fixed. "Still broken" raises a new one linked back.
  raise: (x) => addDoc(collection(db, "issues"), { title: x.title, detail: x.detail, area: x.area, urgent: x.urgent, again: x.again || null, status: "open", ...me() }),
  take: (id, person) => updateDoc(doc(db, "issues", id), { status: "taken", who: person.name, whoUid: person.uid, setBy: LIVE.me, setByUid: auth.currentUser.uid, setAt: serverTimestamp() }),
  fixed: (id, fix) => updateDoc(doc(db, "issues", id), { status: "fixed", fix, fixedBy: LIVE.me, fixedByUid: auth.currentUser.uid, fixedAt: serverTimestamp() }),
  withdrawIssue: (id) => deleteDoc(doc(db, "issues", id)),
  saveNames: (n) => setDoc(doc(db, "settings", "names"), { mgr: n.mgr, bar: n.bar, floor: n.floor, ...me() }),
  saveVenue: (v) => setDoc(doc(db, "settings", "venue"), { lastOrders: v.lastOrders, dayAt: v.dayAt, nightAt: v.nightAt, ...me() }),
  saveAiKey: (key) => setDoc(doc(db, "settings", "ai"), { key, ...me() }),
  aiStart, translate, aiOn: () => !!aiModel,
  saveSeason: (on, sets) => setDoc(doc(db, "settings", "season"), { on, sets, ...me() }),
  // Tonight's close took this long, from the first closing tick to the handover. Written once a night a side.
  closeTime: (day, side, mins) => setDoc(doc(db, "closes", `${day}--${side}`), { day, side, mins, ...me() }),
  // Everything that happened on one business night, read once, for Shift replay (managers). Times are fetched with two
  // hours either side and the app keeps what falls in that night.
  async replay(day) {
    const from = Timestamp.fromMillis(Date.parse(day + "T04:00:00Z")), to = Timestamp.fromMillis(Date.parse(day + "T04:00:00Z") + 30 * 36e5);
    const range = (c, n) => getDocs(query(collection(db, c), where("at", ">=", from), where("at", "<=", to), limit(n))).then(rows).catch(() => []);
    const [events, outlog, reports, sent, issues] = await Promise.all([
      getDocs(query(collection(db, "events"), where("day", "==", day), limit(3000))).then(rows),
      range("outlog", 300), range("reports", 20), LIVE.admin ? range("sent", 300) : [], range("issues", 100)]);
    return { events, outlog, reports, sent, issues };
  },
  saveContacts: (list) => setDoc(doc(db, "settings", "contacts"), { list, ...me() }),
  watchMedia,
  watchQuiz,
  // The host starts a game (taking over one that's finished or left alone for an hour) and moves it on.
  quizHost: (x) => setDoc(doc(db, "quiz", "live"), { game: x.game, qs: x.qs, i: x.i, state: x.state, hide: x.hide, ...quizStamp() }),
  quizMove: (patch) => updateDoc(doc(db, "quiz", "live"), { ...patch, ...quizStamp() }),
  // A player's answers so far for this game, as { question number: the answer picked }.
  quizPick: (game, picks) => setDoc(doc(db, "quiz", "live", "players", auth.currentUser.uid), { game, picks, ...me() }),
  // A drink's photo and video link, saved together. With neither, the record goes.
  setMedia: (drink, photo, video) => (photo || video ? setDoc(doc(db, "drinkMedia", slug(drink)), { drink, photo, video, ...me() }) : deleteDoc(doc(db, "drinkMedia", slug(drink)))),
  PASSWORD_MIN, MAX_PHOTOS, MAX_TRIES, MAX_SENIORS, GATE_MAX, OWNER_ID,
};

const EMPTY = () => ({ lists: {}, uid: null, me: null, username: null, role: null, pin: null, admin: false, owner: false, anon: false, staff: [], seniors: [], gate: { tries: 0 }, out: new Set(), outInfo: new Map(),
  outlog: [], reports: [], contacts: [], names: null, venue: null, season: null, aiKey: null, closes: [], draftPhotos: [], drafts: [], tasks: {}, runs: {}, events: [], labels: [], items: [], signoffs: [], counts: [], countDay: null, lowLines: [], countSetup: null, countErr: false, codes: [], codesErr: false, received: [], restock: [], fixtures: [], issues: [], asks: [], tells: [], sent: [], media: null, quiz: null, quizPlayers: [], seen: [] });
onAuthStateChanged(auth, (u) => {
  LIVE.ready = true;
  if (u) { LIVE.uid = u.uid; LIVE.anon = u.isAnonymous; listen(u.uid); liveChanged("me"); return; }
  unsubAll(); LIVE.loaded.clear();
  Object.assign(LIVE, EMPTY());
  liveChanged("me");
});
liveChanged("me");
