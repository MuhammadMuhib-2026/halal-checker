// Finds halal restaurants with OpenStreetMap, and makes links to people's own map apps.
// Everything here is free and needs no key.
const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter"];

// Food that is often, but not always, halal. The app says "ask first" for these.
const CUISINES = "pakistani|turkish|kebab|uzbek|arab|indian|bangladeshi|middle_eastern|indonesian|malaysian|persian|afghan|lebanese|moroccan|egyptian|syrian|yemeni";

// The map apps people in each country really use, best first. Google Maps is the default.
const LOCAL = {kr: ["Naver Map", "Kakao Map"], cn: ["Amap"]};
for (const c of ["ru", "by", "kz", "uz", "kg", "tj", "am"]) LOCAL[c] = ["Yandex Maps"];
const ALL = ["Google Maps", "Naver Map", "Kakao Map", "Amap", "Yandex Maps", "Apple Maps"];
export const mapsFor = country => [...new Set([...(LOCAL[country] || []), ...ALL])];

// What to search for, in the language each map app understands best.
const WORDS = {
  rest: {"": "halal restaurant", "Naver Map": "할랄 식당", "Kakao Map": "할랄 식당", "Amap": "清真餐厅", "Yandex Maps": "халяль ресторан"},
  food: {"": "halal grocery", "Naver Map": "할랄 식품", "Kakao Map": "할랄 식품", "Amap": "清真食品", "Yandex Maps": "халяль продукты"},
  mosque: {"": "mosque", "Naver Map": "이슬람 사원", "Kakao Map": "이슬람 사원", "Amap": "清真寺", "Yandex Maps": "мечеть"}};

const q = encodeURIComponent;

// Without a place, the map app searches around the person.
export function searchLink(app, what, place) {
  const text = q([WORDS[what][app] || WORDS[what][""], place?.city || place?.name].filter(Boolean).join(" "));
  const at = place && `${place.lon},${place.lat}`;
  return {
    "Naver Map": `https://map.naver.com/p/search/${text}`,
    "Kakao Map": `https://map.kakao.com/link/search/${text}`,
    "Amap": `https://uri.amap.com/search?keyword=${text}${at ? "&center=" + at : ""}`,
    "Yandex Maps": `https://yandex.com/maps/?${at ? `ll=${at}&z=12&` : ""}text=${text}`,
    "Apple Maps": `https://maps.apple.com/?q=${text}`,
    "Google Maps": `https://www.google.com/maps/search/?api=1&query=${text}`}[app];
}

export function placeLink(app, p, city) {
  const name = q(p.name), full = q(`${p.name} ${city}`.trim());
  return {
    "Naver Map": `https://map.naver.com/p/search/${full}`,
    "Kakao Map": `https://map.kakao.com/link/map/${name.replaceAll("%2C", "%20")},${p.lat},${p.lon}`,
    "Amap": `https://uri.amap.com/marker?position=${p.lon},${p.lat}&name=${name}&coordinate=wgs84`,
    "Yandex Maps": `https://yandex.com/maps/?ll=${p.lon},${p.lat}&z=17&text=${name}`,
    "Apple Maps": `https://maps.apple.com/?q=${name}&ll=${p.lat},${p.lon}`,
    "Google Maps": `https://www.google.com/maps/search/?api=1&query=${full}`}[app];
}

export function km(a, b) {
  const r = Math.PI / 180, h = Math.sin((b.lat - a.lat) * r / 2) ** 2
    + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lon - a.lon) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

async function getJson(url, options = {}) {
  const r = await fetch(url, {...options, signal: AbortSignal.timeout(35000)});
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}

function toPlace(hit) {
  const a = hit.address || {};
  return {lat: +hit.lat, lon: +hit.lon, name: hit.display_name || "", country: a.country_code || "",
          city: a.city || a.town || a.county || a.province || a.state || hit.name || ""};
}
const NOMINATIM = "https://nominatim.openstreetmap.org/";
export async function findCity(text) {
  const hits = await getJson(`${NOMINATIM}search?format=jsonv2&addressdetails=1&limit=1&q=${q(text)}`);
  return hits.length ? toPlace(hits[0]) : null;
}
export async function cityAt(lat, lon) {
  const hit = await getJson(`${NOMINATIM}reverse?format=jsonv2&addressdetails=1&zoom=12&lat=${lat}&lon=${lon}`);
  return {...(hit.lat ? toPlace(hit) : {city: "", name: "", country: ""}), lat, lon, me: true};
}

const saysHalal = name => ["halal", "할랄", "حلال", "清真", "халяль"].some(w => name.toLowerCase().includes(w));

// Turn map data into two lists, nearest first: places to eat, and mosques.
export function tidy(elements, center) {
  const food = [], mosques = [];
  for (const e of elements) {
    const t = e.tags || {}, at = e.center || e, name = t.name || t["name:en"];
    if (!name || at.lat === undefined || t["diet:halal"] === "no") continue;
    const group = t.religion === "muslim" ? mosques : food;
    const p = {key: `osm:${e.type}/${e.id}`, name, english: t["name:en"] && t["name:en"] !== name ? t["name:en"] : "",
               listed: ["yes", "only"].includes(t["diet:halal"]) || saysHalal(name), lat: at.lat, lon: at.lon, km: km(center, at),
               food: (t.cuisine || "").replaceAll(";", ", ").replaceAll("_", " "), hours: t.opening_hours || "",
               address: t["addr:full"] || [t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(" ")};
    // The same restaurant is sometimes on the map twice.
    if (!group.some(o => o.name === name && km(o, p) < .05)) group.push(p);
  }
  return [food, mosques].map(g => g.sort((a, b) => a.km - b.km));
}

const seen = new Map();
export async function findPlaces(center, distance) {
  const key = [center.lat, center.lon, distance].join();
  if (seen.has(key)) return seen.get(key);
  const near = `(around:${distance * 1000},${center.lat.toFixed(5)},${center.lon.toFixed(5)})`;
  const query = `[out:json][timeout:25];(nwr["diet:halal"~"^(yes|only)$"]${near};`
    + `nwr["amenity"~"^(restaurant|fast_food|cafe|food_court)$"]["name"~"halal|할랄|حلال|清真|халяль",i]${near};`
    + `nwr["amenity"~"^(restaurant|fast_food)$"]["cuisine"~"${CUISINES}"]${near};`
    + `nwr["amenity"="place_of_worship"]["religion"="muslim"]${near};);out center 400;`;
  let problem;
  for (const url of OVERPASS) {
    try {
      const found = tidy((await getJson(url, {method: "POST", body: new URLSearchParams({data: query})})).elements, center);
      seen.set(key, found);
      return found;
    } catch (e) { problem = e; }
  }
  throw problem;
}
