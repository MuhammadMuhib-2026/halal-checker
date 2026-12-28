// The page: languages, photos, results and restaurants.
import {check, commonWords, hasIngredients, howMuch, overlap, useWords, verdict} from "./checker.js";
import {cityAt, findCity, findPlaces, km, mapsFor, placeLink, searchLink} from "./places.js";
import * as marks from "./marks.js";

const $ = id => document.getElementById(id);
const safe = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt()};`);
const recall = name => { try { return localStorage.getItem(name); } catch { return null; } };
const keep = (name, value) => { try { localStorage.setItem(name, value); } catch { /* private window */ } };

// The pack's language decides which letters to read. Many languages share the same letters.
const PACKS = {en: ["English", "latin"], fr: ["Français", "latin"], de: ["Deutsch", "latin"], es: ["Español", "latin"], it: ["Italiano", "latin"],
  pt: ["Português", "latin"], nl: ["Nederlands", "latin"], tr: ["Türkçe", "latin"], id: ["Bahasa Indonesia", "latin"], ms: ["Bahasa Melayu", "latin"],
  sv: ["Svenska", "latin"], da: ["Dansk", "latin"], no: ["Norsk", "latin"], ko: ["한국어", "ko"], ja: ["日本語", "ja"], zh: ["中文", "zh"], ru: ["Русский", "ru"]};
const letters = () => PACKS[$("pack").value]?.[1] || "auto";
const CITIES = ["Daejeon", "Seoul", "Paris", "London", "Istanbul", "Kuala Lumpur"];
// The usual pack language and country where the person is, from the clock on their device.
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const ZONE_PACK = {"Asia/Seoul": "ko", "Asia/Tokyo": "ja", "Asia/Shanghai": "zh", "Asia/Taipei": "zh", "Asia/Hong_Kong": "zh", "Europe/Moscow": "ru"};
// When the app looks for the language by itself, it tries the likeliest letters first.
const ORDER = [...new Set([ZONE_PACK[zone] === "ja" ? "zh" : ZONE_PACK[zone] || "latin", "ko", "latin", "zh", "ru"])];
const likely = kind => { if (ORDER.includes(kind)) ORDER.unshift(...ORDER.splice(ORDER.indexOf(kind), 1)); };
likely(recall("letters")); // the letters found last time
const ZONE_COUNTRY = {"Asia/Seoul": "kr", "Asia/Shanghai": "cn", "Europe/Moscow": "ru", "Asia/Tashkent": "uz", "Asia/Almaty": "kz"};

const [LANGS, words] = await Promise.all(["languages", "words"].map(f => fetch(`data/${f}.json`).then(r => r.json())));
useWords(words);
let t, names; // the words of the chosen language
const say = (key, values = {}) => t[key].replace(/\{(\w+)\}/g, (_, k) => values[k]);

function toast(text, time = 2600) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $("toast").hidden = true, time);
}

// ---------- The reader, working in the background ----------

const worker = new Worker("reader.js", {type: "module"});
const waiting = new Map();
let count = 0;
worker.onmessage = ({data}) => {
  const job = waiting.get(data.id);
  if (data.progress !== undefined) return job.progress?.(data.progress);
  waiting.delete(data.id);
  if (data.error) job.fail(new Error(data.error)); else job.done(data.result);
};
worker.onerror = e => { for (const job of waiting.values()) job.fail(new Error(e.message || "reader")); waiting.clear(); };
const ask = (message, progress) => new Promise((done, fail) => {
  waiting.set(++count, {done, fail, progress});
  worker.postMessage({...message, id: count});
});

async function getReady() {
  const kind = letters() === "auto" ? ORDER[0] : letters(), pack = $("pack").value, bar = $("loading").querySelector("i");
  const slow = setTimeout(() => $("loading").hidden = false, 400);
  $("loading-text").textContent = t.ready;
  try {
    await ask({task: "ready", kind}, p => { bar.style.width = `${p * 100}%`; });
    if (pack === $("pack").value) $("loading").hidden = true;
  } catch {
    $("loading").hidden = false;
    $("loading-text").textContent = t.offline;
  }
  clearTimeout(slow);
}

// ---------- Page 1: check food ----------

const photos = []; // {key, blob, url, kind, lines, extra, blurry, failed, edited, logo}
let turn = Promise.resolve();

function addPhotos(files) {
  for (const blob of files) {
    if (!blob.type.startsWith("image/")) continue;
    const photo = {key: `${Date.now()}-${Math.random()}`, blob, url: URL.createObjectURL(blob)};
    photos.push(photo);
    turn = turn.then(() => readPhoto(photo));
  }
  showResults();
}

async function readPhoto(photo, only) {
  if (!photos.includes(photo)) return;
  const pack = $("pack").value, letter = only || letters(), file = {key: photo.key, blob: photo.blob};
  Object.assign(photo, {lines: null, failed: false, edited: null, closer: false});
  showResults();
  try {
    let got = await ask({task: "read", kind: letter, order: ORDER, file});
    // The quick look is usually enough. Look again only when it can't give an answer.
    const reason = verdict(check(got.lines, got.kind, got.extra), got.lines, got.kind, got.blurry, false, cutOff([got], got.kind))[1];
    if (["unreadable", "blurry", "partial", "cut"].includes(reason)) {
      photo.closer = true;
      showResults();
      const more = await ask({task: "read", kind: letter, order: ORDER, file, careful: true});
      got = more.kind !== got.kind ? more
        : {...got, lines: [...got.lines, ...more.lines], extra: [...got.extra, ...more.extra], blurry: Math.min(got.blurry, more.blurry),
            cut: commonWords(more.lines, more.kind) ? more.cut : got.cut};
    }
    if (hasIngredients(got.lines, got.kind)) {
      const kind = got.kind === "ja" ? "zh" : got.kind;
      likely(kind);
      keep("letters", kind);
    }
    if (pack === $("pack").value) Object.assign(photo, got);
  } catch (e) {
    console.warn(e);
    photo.failed = true;
  }
  if (!only) matchPhotos();
  showResults();
}

// Several photos: do they show one product? Look for text that they share. The person can
// always change the answer with the tick box.
let decided = false;
function matchPhotos() {
  if (decided || photos.length < 2 || photos.some(p => !p.lines && !p.failed)) return;
  const good = photos.filter(p => p.lines), group = new Set(good.slice(0, 1));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of good) if (!group.has(p) && [...group].some(q => overlap(p.lines, q.lines) > .2)) { group.add(p); grew = true; }
  }
  const whole = photos.filter(p => p.lines && howMuch(p.lines, p.kind) === "all").length;
  $("same").checked = group.size === photos.length && whole < photos.length; // complete lists stay apart: maybe two flavours
  if ($("same").checked) sameLetters();
}

// Photos of one product have one language. Read again any photo that was taken for another one.
function sameLetters() {
  const best = photos.filter(p => p.lines).sort((a, b) => commonWords(b.lines, b.kind) - commonWords(a.lines, a.kind))[0];
  for (const p of photos) if (p.lines && p.kind !== best.kind && !commonWords(p.lines, p.kind)) turn = turn.then(() => readPhoto(p, best.kind));
}

function removePhoto(photo) {
  photos.splice(photos.indexOf(photo), 1);
  URL.revokeObjectURL(photo.url);
  together = null;
  if (photos.length < 2) decided = $("same").checked = false;
  showResults();
}

// Is a part of the list still missing? One photo can show it all. Several photos around a can must
// show its start and its end, and share some text, so that nothing between them is missed.
function cutOff(list, kind) {
  const useful = list.filter(p => commonWords(p.lines, kind));
  if (useful.some(p => !p.cut.left && !p.cut.right && howMuch(p.lines, kind) === "all")) return false;
  if (!useful.some(p => !p.cut.left) || !useful.some(p => !p.cut.right)) return true;
  const chain = new Set(useful.slice(0, 1));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of useful) if (!chain.has(p) && [...chain].some(q => overlap(p.lines, q.lines) > .1)) { chain.add(p); grew = true; }
  }
  return chain.size < useful.length;
}

// Several photos of one product: use all the text. Only photos with ingredients count for blur,
// not the front of the pack.
const merge = (list, kind) => ({url: list[0].url, count: list.length, kind, cut: cutOff(list, kind), lines: list.flatMap(p => p.lines), extra: list.flatMap(p => p.extra),
  blurry: list.reduce((n, p) => n + (commonWords(p.lines, kind) ? p.blurry : 0), 0)});
let together = null;

function showResults() {
  const box = $("results"), many = photos.length > 1, same = many && $("same").checked, busy = photos.some(p => !p.lines && !p.failed);
  $("same-row").hidden = !many;
  $("same-row").classList.toggle("look", many && !same && !busy && photos.some(p => p.lines && howMuch(p.lines, p.kind) !== "all"));
  document.body.classList.toggle("reading", busy);
  let items = photos;
  if (same && !busy) {
    const good = photos.filter(p => p.lines), key = good.map(p => p.key).join();
    if (good.length && together?.key !== key) together = {key, ...merge(good, [...good].sort((a, b) => commonWords(b.lines, b.kind) - commonWords(a.lines, a.kind))[0].kind)};
    items = good.length ? [together] : photos;
  }
  const ids = new Set(items.map(p => p.key));
  for (const old of [...box.children]) if (!ids.has(old.dataset.key)) old.remove();
  items.forEach((p, i) => {
    let item = [...box.children].find(e => e.dataset.key === p.key);
    if (!item) {
      item = document.createElement("article");
      item.className = "item";
      item.dataset.key = p.key;
      box.append(item);
    }
    const state = JSON.stringify([!!p.lines, p.failed, p.closer, p.logo, p.edited, p.kind, $("language").value, i, items.length]);
    if (item.dataset.state !== state) { // draw only what changed, so animations don't restart
      item.dataset.state = state;
      showProduct(item, p, many && !same ? i + 1 : 0);
    }
  });
}

function showProduct(item, p, number) {
  if (p.failed) {
    item.innerHTML = `<p class="warn">${safe(t.offline)}</p><button class="button">${safe(t.again)}</button>`;
    item.querySelector("button").onclick = () => { p.failed = false; showResults(); turn = turn.then(() => readPhoto(p)); };
    return;
  }
  if (!p.lines) {
    item.innerHTML = `<div class="scan"><img alt="" src="${p.url}"><i></i></div><p>${safe(p.closer ? t.closer : t.reading)}${number ? ` ${number}/${photos.length}` : ""}</p>`;
    return;
  }
  // Once the person corrects the text, trust only their version.
  const lines = p.edited === null || p.edited === undefined ? p.lines : p.edited.split("\n");
  const [extra, blurry] = lines === p.lines ? [p.extra, p.blurry] : [[], 0];
  const missing = lines === p.lines && (p.count > 1 ? p.cut : cutOff([p], p.kind)); // a person who corrects the text knows better
  const findings = check(lines, p.kind, extra), [answer, reason] = verdict(findings, lines, p.kind, blurry, p.logo, missing);
  const opened = item.querySelector("details")?.open;
  const groups = ["avoid", "meat", "ask", "shared", "note"].map((level, i) => {
    const chips = findings.filter(f => f.level === level).map(f =>
      `<span class="chip"><b>${safe(names[f.id])}</b> ${safe(f.word)}${f.sure ? "" : ` · ${safe(t.maybe)}`}</span>`).join("");
    return chips && `<div class="group ${level}" style="animation-delay:${.2 + i * .12}s"><h3>${safe(level === "avoid" ? t.no : t["h_" + level])}</h3>${chips}</div>`;
  }).join("");
  item.innerHTML = `<div class="card ${answer}"><div class="mark" aria-hidden="true">${{halal: "✓", unsure: "?", no: "✕"}[answer]}</div>
    <div><h2>${number ? number + ". " : ""}${safe(t[answer])}</h2>${safe(t[reason === "logo" ? "r_logo" : reason])}${p.count > 1 ? `<small>${safe(say("joined", {n: p.count}))}</small>` : ""}</div><img alt="" src="${p.url}">${photos.includes(p) ? `<button class="x" aria-label="${safe(t.remove)}" title="${safe(t.remove)}">×</button>` : ""}</div>
    ${blurry && !["blurry", "unreadable", "partial", "cut"].includes(reason) ? `<p class="small">${safe(t.blurry)}</p>` : ""}
    ${reason === "unreadable" ? `<p>${safe(t.packhint)}</p>${findings.length ? `<p>${safe(t.elsewhere)}</p>` : ""}` : ""}${groups}
    <label class="tick"><input type="checkbox" ${p.logo ? "checked" : ""}><span>${safe(t.logo)}</span></label>
    <details ${opened ? "open" : ""}><summary>${safe(t.text)}</summary><textarea spellcheck="false" dir="auto" aria-label="${safe(t.text)}"></textarea><button class="button" style="margin-top:10px">${safe(t.again)}</button></details>`;
  item.querySelector("textarea").value = lines.join("\n");
  item.querySelector("input").onchange = e => { p.logo = e.target.checked; showResults(); };
  if (item.querySelector(".x")) item.querySelector(".x").onclick = () => removePhoto(p);
  item.querySelector("details button").onclick = () => { p.edited = item.querySelector("textarea").value; showResults(); };
  if (answer === "halal" && !p.party) {
    p.party = true;
    for (let i = 0; i < 16; i++) {
      const star = Object.assign(document.createElement("span"), {className: "star", textContent: "✦"}), a = i / 16 * 2 * Math.PI;
      star.style.cssText = `--x:${Math.cos(a) * 170}px;--y:${Math.sin(a) * 120}px;animation-delay:${.35 + i % 4 * .06}s`;
      star.onanimationend = () => star.remove();
      item.querySelector(".card").append(star);
    }
  }
}

// ---------- Page 2: halal restaurants ----------

let place = null, distance = 15, shown = 15, found = null, search = 0, map = null;

async function goTo(finding) {
  const me = ++search;
  $("where").innerHTML = `<p>${safe(t.search)}…</p>`;
  try {
    const next = await finding;
    if (me !== search) return;
    if (!next) { $("where").innerHTML = `<p class="warn">${safe(t.nocity)}</p>`; return; }
    place = next;
    shown = 15;
    $("where").innerHTML = "";
    showMapApps();
    await loadPlaces();
  } catch (e) {
    console.warn(e);
    if (me === search) $("where").innerHTML = `<p class="warn">${safe(e.code ? t.noloc : t.offline)}</p>`; // e.code: the person's location is off
  }
}

function showMapApps() {
  const country = place ? place.country : ZONE_COUNTRY[zone] || "", list = $("mapapp");
  if (list.dataset.country !== country) { // each country starts with its own favourite map app
    list.dataset.country = country;
    list.innerHTML = mapsFor(country).map(m => `<option>${m}</option>`).join("");
  }
  showMapButtons();
}

function showMapButtons() {
  const near = !place || place.me, app = $("mapapp").value, box = document.querySelector(".go");
  box.querySelector("h2").textContent = near ? t.golead : say("gocity", {city: place.city || place.name});
  box.querySelector("div").innerHTML = [["rest", "plate"], ["food", "basket"], ["mosque", "mosque"]].map(([what, icon]) =>
    `<a href="${safe(searchLink(app, what, near ? null : place))}" target="_blank" rel="noopener"><img alt="" src="img/${icon}.svg"><b>${safe(t["go" + what])}</b><small>${app}</small></a>`).join("");
}

async function loadPlaces() {
  const me = ++search, box = $("places");
  found = null;
  map = null;
  box.innerHTML = `<p>${safe(t.search)}…</p>`;
  try {
    const [[food, mosques], extra] = await Promise.all([findPlaces(place, distance), marks.load(place, distance)]);
    if (me !== search) return;
    found = {food, mosques, ...extra};
    showPlaces();
  } catch (e) {
    console.warn(e);
    if (me === search) box.innerHTML = `<p class="warn">${safe(t.offline)}</p>`;
  }
}

function iconFor(p) {
  const text = `${p.food || ""} ${p.name}`.toLowerCase(), has = list => list.some(w => text.includes(w));
  if (has(["kebab", "turkish", "uzbek", "arab", "middle", "lebanese", "syrian"])) return "kebab";
  return has(["indian", "pakistani", "bangladeshi", "indonesian", "malaysian", "noodle", "korean", "bowl", "curry"]) ? "bowl" : "plate";
}

function eatCard(p, kind) {
  const votes = kind === "mosque" ? null : found.votes.of(p.key), own = marks.mine(p.key);
  const level = votes && ["no", "some", "all"].reduce((a, b) => votes[b] > votes[a] ? b : a); // a tie counts as the stricter answer
  const label = {all: t.all, some: t.some, no: t.no};
  const details = [p.english, p.food, p.address, p.hours].filter(Boolean).map(safe).join(" · ");
  return `<div class="eat ${kind}"><a href="${safe(placeLink($("mapapp").value, p, place.city))}" target="_blank" rel="noopener">
    <img alt="" src="img/${kind === "mosque" ? "mosque" : iconFor(p)}.svg"><div><b>${safe(p.name)}</b><small>${details}</small>
    ${votes ? `<span class="tag ${level === "no" ? "bad" : ""}">${safe(t.says)}: ${safe(label[level])} (${votes[level]})</span>` : ""}</div>
    ${p.key.startsWith("user:") ? "" : `<span>${safe(say("away", {n: p.km.toFixed(1)}))}</span>`}</a>
    ${kind === "mosque" ? "" : `<details><summary>${safe(t.mark)}</summary><div class="pills">${Object.entries(label).map(([v, w]) =>
      `<button data-key="${safe(p.key)}" data-level="${v}" aria-pressed="${own === v}">${safe(w)}</button>`).join("")}</div></details>`}</div>`;
}

function showPlaces() {
  if (!found) return;
  const box = $("places"), start = place.me ? t.mespot : place.city || place.name;
  const refused = p => { const v = found.votes.of(p.key); return Boolean(v) && v.no >= Math.max(v.all, v.some); };
  const all = [...found.food, ...found.added.map(p => ({...p, listed: false}))];
  const listed = all.filter(p => p.listed && !refused(p)), maybe = all.filter(p => !p.listed || refused(p)).sort((a, b) => refused(a) - refused(b));
  let left = shown;
  const list = [["listed", listed], ["perhaps", maybe]].map(([kind, group]) => {
    const part = group.slice(0, Math.max(0, left));
    left -= group.length;
    return part.length ? `<h2 class="head">${safe(t[kind])} (${group.length})</h2>${part.map(p => eatCard(p, kind)).join("")}` : "";
  }).join("");
  box.innerHTML = `<p>${safe(say("howfar", {city: start}))}</p><div class="pills" id="distance">${
      [[2, t.walk], [5, t.nearme], [15, t.wholecity], [30, t.wider]].map(([n, w]) => `<button data-km="${n}" aria-pressed="${n === distance}">${safe(w)} · ${n} km</button>`).join("")}</div>
    ${all.length ? `<div class="legend"><span><i></i>${safe(t.listed)}</span><span><i class="maybe"></i>${safe(t.perhaps)}</span></div>
      <p class="small">${safe(say("distnote", {city: start}))}</p><div id="map"></div>` : `<p class="warn">${safe(t.none)}</p>`}
    ${list}${left < 0 ? `<button class="button wide" id="more">${safe(t.showmore)}</button>` : ""}
    ${place.country === "kr" ? `<a class="button wide" target="_blank" rel="noopener" href="https://english.visitkorea.or.kr/svc/thingsToDo/subMuslimFriendly.do">VisitKorea · Muslim-friendly restaurants</a>` : ""}
    <details><summary>${safe(t.addplace)}</summary><form id="add"><label class="field"><span>${safe(t.rname)}</span><input type="text" name="name" maxlength="80" required></label>
      <label class="field"><span>${safe(t.address)}</span><input type="text" name="address" maxlength="160"></label>
      <label class="tick"><input type="radio" name="level" value="all" checked><span>${safe(t.all)}</span></label><label class="tick"><input type="radio" name="level" value="some"><span>${safe(t.some)}</span></label>
      <button class="button main">${safe(t.add)}</button></form></details>
    ${found.mosques.length ? `<h2 class="head">${safe(t.mosques)}</h2>${found.mosques.slice(0, 5).map(p => eatCard({...p, food: ""}, "mosque")).join("")}` : ""}
    <p class="small">${safe(t.eatnote)} <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a></p>`;
  if (found.food.length) drawMap(found.food);
}

function drawMap(list) {
  const L = window.L;
  if (!L || !$("map")) return $("map")?.remove();
  map = L.map("map", {scrollWheelZoom: false});
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'}).addTo(map);
  for (const p of list) L.circleMarker([p.lat, p.lon], {radius: 9, weight: 2, color: "#fff8e8", fillColor: p.listed ? "#0e7a55" : "#c9722a", fillOpacity: 1}).addTo(map)
    .bindPopup(`<b>${safe(p.name)}</b><br>${safe(p.listed ? t.listed : t.perhaps)}<br><a target="_blank" rel="noopener" href="${safe(placeLink($("mapapp").value, p, place.city))}">${safe($("mapapp").value)}</a>`);
  map.fitBounds(L.latLngBounds(list.map(p => [p.lat, p.lon])).pad(.15), {maxZoom: 15});
}

$("places").onclick = async e => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.km) { distance = +b.dataset.km; shown = 15; loadPlaces(); }
  else if (b.id === "more") { shown += 15; showPlaces(); }
  else if (b.dataset.level) {
    const p = [...found.food, ...found.added].find(x => x.key === b.dataset.key);
    b.disabled = true;
    try {
      await marks.mark({key: p.key, lat: p.lat, lon: p.lon}, b.dataset.level);
      Object.assign(found, await marks.load(place, distance));
      showPlaces();
      toast(t.thanks);
    } catch (e) { console.warn(e); b.disabled = false; toast(t.offline); }
  }
};
$("places").onsubmit = async e => {
  e.preventDefault();
  const form = new FormData(e.target), name = form.get("name").trim();
  if (!name) return;
  try {
    await marks.addPlace(name, form.get("address").trim(), place, form.get("level"));
    Object.assign(found, await marks.load(place, distance));
    showPlaces();
    toast(t.thanks);
  } catch (e) { console.warn(e); toast(t.offline); }
};

// ---------- Decoration ----------

// Little lights and food pictures that drift up behind the page.
for (let i = 0; i < 26; i++) {
  const food = i % 4 === 0, e = document.createElement(food ? "img" : "i");
  if (food) Object.assign(e, {src: `img/${["plate", "bowl", "kebab", "mosque", "basket"][i / 4 % 5 | 0]}.svg`, alt: ""});
  const size = food ? 34 + i % 3 * 12 : 3 + i % 4 * 2;
  e.style.cssText = `left:${(i * 37 + 7) % 100}%;width:${size}px;height:${size}px;--sway:${i % 2 ? 40 : -40}px;animation-duration:${16 + i * 7 % 15}s;animation-delay:-${i * 5 % 29}s`;
  $("sky").append(e);
}
for (let i = 0; i < 12; i++) { // stars in the windows
  const e = document.createElement("i"), x = [[10, 30], [40, 60], [70, 90]][i % 3];
  e.style.cssText = `left:${x[0] + (i * 29 % 100) / 100 * (x[1] - x[0])}%;top:${44 + i * 17 % 26}%;animation-delay:-${i * .7}s`;
  $("twinkle").append(e);
}
// Things rise into view when the person scrolls to them.
const seen = new IntersectionObserver(list => { for (const e of list) if (e.isIntersecting) { e.target.classList.add("in"); seen.unobserve(e.target); } }, {rootMargin: "0px 0px -30px"});
new MutationObserver(() => { for (const e of document.querySelectorAll(".eat:not(.wait), .head:not(.wait)")) { e.classList.add("wait"); seen.observe(e); } }).observe($("places"), {childList: true});

// ---------- Start ----------

function setLanguage(code) {
  ({ui: t, terms: names} = LANGS[code]);
  document.documentElement.lang = code;
  document.documentElement.dir = LANGS[code].rtl ? "rtl" : "ltr";
  document.title = t.title;
  $("pack").querySelector("[value=auto]").textContent = `✨ ${t.auto}`;
  for (const e of document.querySelectorAll("[data-t]")) e.textContent = t[e.dataset.t];
  showResults();
  showMapApps();
  showPlaces();
}
function openPage(page) {
  for (const p of ["check", "eat"]) {
    $("tab-" + p).setAttribute("aria-selected", p === page);
    $("page-" + p).hidden = p !== page;
  }
}

const wanted = [recall("language"), ...navigator.languages.map(l => l.split("-")[0])].find(l => l in LANGS) || "en";
$("language").innerHTML = Object.entries(LANGS).map(([c, l]) => `<option value="${c}">${l.name}</option>`).join("");
$("language").value = wanted;
$("language").onchange = e => { keep("language", e.target.value); setLanguage(e.target.value); };
$("pack").innerHTML = `<option value="auto"></option>` + Object.entries(PACKS).map(([k, [name]]) => `<option value="${k}">${name}</option>`).join("");
$("pack").value = "auto";
$("pack").onchange = () => {
  together = null;
  getReady();
  for (const p of photos) { p.lines = null; p.failed = false; turn = turn.then(() => readPhoto(p)); } // read again with the new letters
  showResults();
};
for (const id of ["files", "camera"]) $(id).onchange = e => { addPhotos(e.target.files); e.target.value = ""; };
$("same").onchange = () => { decided = true; if ($("same").checked) sameLetters(); showResults(); };
$("drop").ondragover = e => { e.preventDefault(); $("drop").classList.add("over"); };
$("drop").ondragleave = () => $("drop").classList.remove("over");
$("drop").ondrop = e => { e.preventDefault(); $("drop").classList.remove("over"); addPhotos(e.dataTransfer.files); };
for (const p of ["check", "eat"]) $("tab-" + p).onclick = () => openPage(p);
$("search").onsubmit = e => { e.preventDefault(); const text = $("city").value.trim(); if (text) goTo(findCity(text)); };
$("cities").innerHTML = CITIES.map(c => `<button>${c}</button>`).join("");
$("cities").onclick = e => { if (e.target.tagName === "BUTTON") goTo(findCity(e.target.textContent)); };
$("near").onclick = () => goTo(new Promise((done, fail) => navigator.geolocation
  ? navigator.geolocation.getCurrentPosition(done, () => fail({code: 1}), {timeout: 15000, maximumAge: 300000}) : fail({code: 1}))
  .then(p => cityAt(+p.coords.latitude.toFixed(3), +p.coords.longitude.toFixed(3))));
$("mapapp").onchange = () => { showMapButtons(); showPlaces(); };

// The browser offers to install the app; iPhones have no such offer, so show people where to tap.
let offer = null;
const iphone = /iPhone|iPad/.test(navigator.userAgent), installed = navigator.standalone || matchMedia("(display-mode: standalone)").matches;
addEventListener("beforeinstallprompt", e => { e.preventDefault(); offer = e; $("install").hidden = false; });
addEventListener("appinstalled", () => $("install").hidden = true);
if (iphone && !installed) $("install").hidden = false;
$("install").onclick = async () => {
  if (!offer) return toast(t.ioshint, 6000);
  offer.prompt();
  await offer.userChoice;
  offer = null;
  $("install").hidden = true;
};

setLanguage(wanted);
openPage("check");
getReady();
// Keeps a copy on the device, so checking food works without internet after the first time.
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
