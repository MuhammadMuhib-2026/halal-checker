// Halal marks and restaurants that people add.
// Without a Firebase project they stay on this phone. With one, everybody shares them.
import {firebase} from "./config.js";
import {km} from "./places.js";

const shared = Boolean(firebase.apiKey && firebase.projectId);
const DOCS = `https://firestore.googleapis.com/v1/projects/${firebase.projectId}/databases/(default)/documents`;
const LEVELS = ["all", "some", "no"];

const recall = (name, empty) => { try { return JSON.parse(localStorage.getItem(name)) ?? empty; } catch { return empty; } };
const keep = (name, value) => { try { localStorage.setItem(name, JSON.stringify(value)); } catch { /* private window */ } };

// The map is cut into squares of a quarter degree, so a search reads only the squares nearby.
const SIZE = .25, cellOf = (lat, lon) => `${Math.floor(lat / SIZE)}_${Math.floor(lon / SIZE)}`;
function cellsAround({lat, lon}, distance) {
  const dy = distance / 111, dx = dy / Math.max(.2, Math.cos(lat * Math.PI / 180)), cells = new Set();
  for (let y = lat - dy; y < lat + dy + SIZE; y += SIZE) for (let x = lon - dx; x < lon + dx + SIZE; x += SIZE)
    cells.add(cellOf(Math.min(y, lat + dy), Math.min(x, lon + dx)));
  return [...cells].slice(0, 30);
}

async function post(url, body, options = {}) {
  const r = await fetch(url, {method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
                              ...options, headers: {"Content-Type": "application/json", ...options.headers}});
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}

// Each phone gets an anonymous account: no name, email or password.
async function me() {
  let who = recall("person", null);
  if (who && who.until > Date.now() + 60000) return who;
  if (who) {
    try {
      const r = await post(`https://securetoken.googleapis.com/v1/token?key=${firebase.apiKey}`, {grant_type: "refresh_token", refresh_token: who.refresh});
      who = {uid: r.user_id, token: r.id_token, refresh: r.refresh_token, until: Date.now() + r.expires_in * 1000};
    } catch { who = null; }
  }
  if (!who) {
    const r = await post(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${firebase.apiKey}`, {returnSecureToken: true});
    who = {uid: r.localId, token: r.idToken, refresh: r.refreshToken, until: Date.now() + r.expiresIn * 1000};
  }
  keep("person", who);
  return who;
}

const wrap = v => typeof v === "number" ? {doubleValue: v} : v instanceof Date ? {timestampValue: v.toISOString()} : {stringValue: v};
const unwrap = f => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.stringValue ?? Number(v.doubleValue ?? v.integerValue)]));
const save = (path, who, data) => post(`${DOCS}/${path}`, {fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, wrap(v)]))},
  {method: "PATCH", headers: {Authorization: `Bearer ${who.token}`}});
async function nearby(collection, cells) {
  const rows = await post(`${DOCS}:runQuery`, {structuredQuery: {from: [{collectionId: collection}], limit: 500,
    where: {fieldFilter: {field: {fieldPath: "cell"}, op: "IN", value: {arrayValue: {values: cells.map(wrap)}}}}}});
  return rows.filter(r => r.document).map(r => ({id: r.document.name.split("/").pop(), ...unwrap(r.document.fields)}));
}

const safe = key => key.replaceAll("/", "-"); // names in the database can't hold a slash

// Returns {votes: {place: {all, some, no}}, added: [places]}.
export async function load(center, distance) {
  let marks = Object.entries(recall("marks", {})).map(([place, level]) => ({place, level})), added = recall("added", []);
  if (shared) {
    try {
      const cells = cellsAround(center, distance);
      const [a, b] = await Promise.all([nearby("marks", cells), nearby("places", cells)]);
      marks = a;
      added = b.map(p => ({...p, key: `user:${p.id}`}));
    } catch (e) { console.warn("Shared marks are not available:", e.message); }
  }
  const votes = {};
  for (const m of marks) if (LEVELS.includes(m.level)) (votes[m.place] ??= {all: 0, some: 0, no: 0})[m.level]++;
  return {votes: {of: key => votes[safe(key)]}, added: added.filter(p => km(center, p) <= distance)};
}

export const mine = key => recall("marks", {})[safe(key)];

export async function mark(place, level) {
  if (shared) {
    const who = await me();
    await save(`marks/${who.uid}_${safe(place.key)}`, who, {place: safe(place.key), cell: cellOf(place.lat, place.lon), level, time: new Date()});
  }
  keep("marks", {...recall("marks", {}), [safe(place.key)]: level});
}

export async function addPlace(name, address, {lat, lon}, level) {
  let id = Math.random().toString(36).slice(2, 10);
  const place = {name: name.slice(0, 80), address: address.slice(0, 160), lat, lon};
  if (shared) {
    const who = await me();
    id = `${who.uid}_${id}`;
    await save(`places/${id}`, who, {...place, cell: cellOf(lat, lon), time: new Date()});
  } else keep("added", [...recall("added", []), {...place, key: `user:${id}`}]);
  await mark({...place, key: `user:${id}`}, level);
}
