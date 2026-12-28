// Finds risky ingredients in label text. No AI and no internet: only data/words.json.
//
// Two kinds of labels:
// - "joined" (Korean, Japanese, Chinese): spaces mean little, so look for words inside the text.
// - "words" (English, French, German, Russian...): compare whole words, so "ham" is not found in "graham".

const L = "[\\p{L}\\p{N}_]"; // any letter in any alphabet (JavaScript's \w knows only English)
const START = `(?<!${L})`, END = `(?!${L})`;
const ORDER = ["avoid", "meat", "ask", "shared", "note"];
let TERMS, LABELS;

export function useWords(data) { TERMS = data.terms; LABELS = data.labels; }

// ---------- Text tools ----------

const escape = s => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const squash = s => s.replace(/[^\p{L}\p{N}]/gu, "");

// Small letters without accents: "Gélatine" and "GELATINE" become "gelatine". E 471 becomes e471.
export function plain(s) {
  s = s.toLowerCase().replaceAll("ß", "ss").replaceAll("ı", "i").replaceAll("ø", "o").replaceAll("æ", "ae").replaceAll("œ", "oe");
  return s.normalize("NFKD").replace(/\p{M}/gu, "").replace(new RegExp(`${START}e[\\s-]?(\\d{3})`, "gu"), "e$1");
}

// Fewest one-letter mistakes between a word and a text (or any part of it).
function mistakes(word, text, anywhere) {
  let row = Array.from({length: text.length + 1}, (_, j) => anywhere ? 0 : j);
  for (let i = 1; i <= word.length; i++) {
    const next = [i];
    for (let j = 1; j <= text.length; j++)
      next.push(Math.min(row[j - 1] + (word[i - 1] !== text[j - 1]), row[j] + 1, next[j - 1] + 1));
    row = next;
  }
  return anywhere ? Math.min(...row) : row[row.length - 1];
}
const close = (word, text) => mistakes(word.normalize("NFD"), text.normalize("NFD"), true) <= 1;

const patterns = new Map();
function pattern(word) { // "schwein*" finds "Schweinefleisch"
  if (!patterns.has(word)) {
    const parts = plain(word).split(/[\s-]+/).filter(Boolean).map(p => p.split("*").map(escape).join(L + "*"));
    patterns.set(word, new RegExp(START + parts.join("[^\\p{L}\\p{N}]+") + END, "gu"));
  }
  const p = patterns.get(word);
  p.lastIndex = 0;
  return p;
}
const wordsIn = text => new Set(text.match(new RegExp(L + "+", "gu")) || []);

// ---------- Finding words ----------

// Returns [text, isSharedFactoryWarning] pairs.
function joinedParts(lines, label) {
  const parts = [];
  let text = lines.join("\n");
  if (label.shared_sentence) // "This product is made in the same factory as..." can wrap lines
    text = text.replace(new RegExp(label.shared_sentence, "gu"), m => (parts.push([squash(m), true]), "\n"));
  for (let part of text.split(/[\n•·.。]|(?<=함유)|(?<=含む)/)) {
    part = squash(part);
    const m = part.match(new RegExp(label.shared.join("|"), "u"));
    if (!m) parts.push([part, false]);
    else if (label === LABELS.zh) // in Chinese the warning comes first, the food after it
      parts.push([part.slice(0, m.index), false], [part.slice(m.index), true]);
    else parts.push([part, !label.titles.some(t => part.includes(t))]);
  }
  return parts;
}

function wordParts(lines, label) {
  const text = plain(lines.join("\n").replace(new RegExp(`(${L})-\\n\\s*(?=${L})`, "gu"), "$1").replaceAll("\n", " "));
  // "May contain traces of ..." lasts until the sentence ends or a new list starts.
  const stop = [...label.stop, ...label.titles.map(t => escape(plain(t)))].join("|");
  const shared = label.shared.map(s => s.replaceAll("\\w", L)).join("|");
  const warning = new RegExp(`(?:${shared})(?:(?!\\.\\s|${START}(?:${stop})${END})[^\\n]){0,160}`, "gu");
  const parts = [...text.matchAll(warning)].map(m => [m[0], true]);
  return [...parts, [text.replace(warning, " . "), false]];
}

// "exact", "close" or null. Short words must be exact: they match by accident too easily.
// Korean letters are made of smaller parts, so 3 are enough. In Chinese and Japanese one
// different character is a different word (動物 animal, 植物 plant), so those need 5.
function find(word, text, words, style) {
  if (style === "joined") {
    if (text.includes(word)) return "exact";
    return word.length >= (/^[가-힣]/.test(word) ? 3 : 5) && close(word, text) ? "close" : null;
  }
  if (pattern(word).test(text)) return "exact";
  word = plain(word);
  if (word.length >= 8 && /^\p{L}+$/u.test(word))
    for (const w of words) if (Math.abs(w.length - word.length) <= 1 && mistakes(word, w, false) <= 1) return "close";
  return null;
}

// Returns findings: {level, id, word, sure}. `extra` holds words cut in half at the end of a line.
export function check(lines, kind, extra = []) {
  const label = LABELS[kind], joined = label.style === "joined", found = new Map();
  for (let [text, shared] of joined ? joinedParts([...lines, ...extra], label) : wordParts(lines, label)) {
    for (const safe of label.ignore) text = joined ? text.replaceAll(safe, "|") : text.replace(pattern(safe), " | ");
    const words = joined ? null : wordsIn(text);
    for (const [id, list] of Object.entries(label.words)) {
      let level = TERMS[id].level;
      if (shared) {
        if (level === "ask" || level === "note") continue;
        level = "shared";
      }
      for (const word of list) {
        const match = find(word, text, words, label.style);
        if (!match) continue;
        const sure = match === "exact", key = level + id;
        if (!found.has(key) || (sure && !found.get(key).sure)) found.set(key, {level, id, word: word.replaceAll("*", "…"), sure});
        if (sure) break;
      }
    }
  }
  return [...found.values()].sort((a, b) => ORDER.indexOf(a.level) - ORDER.indexOf(b.level));
}

// ---------- The answer ----------

// Returns [answer, reason]. The answer is "no", "unsure" or "halal".
//
// "halal" needs proof that the whole list was really read: its title, common ingredients in a
// language the app knows, and no garbled lines. Otherwise a bad photo would look halal.
export function verdict(findings, lines, kind, blurry = 0, halalLogo = false, cut = false) {
  const levels = new Set(findings.map(f => f.level)), read = howMuch(lines, kind);
  if (read === "nothing") return ["unsure", "unreadable"];
  if (levels.has("avoid")) return ["no", "avoid"];
  if (halalLogo) return ["halal", "logo"];
  for (const level of ["meat", "ask", "shared"]) if (levels.has(level)) return ["unsure", level];
  if (read === "part") return ["unsure", "partial"];
  if (cut) return ["unsure", "cut"];
  return blurry ? ["unsure", "blurry"] : ["halal", "clear"];
}

// How many common ingredients were read, in the language that fits best?
export function commonWords(lines, kind) {
  const label = LABELS[kind];
  if (label.style === "joined") { const text = squash(lines.join("")); return label.common[0].filter(w => text.includes(w)).length; }
  const words = wordsIn(plain(lines.join(" ")));
  return Math.max(...label.common.map(list => list.filter(w => words.has(w)).length));
}

// "all": the title and some ingredients. "part": three ingredients without the title, for
// example the back of a can. "nothing": no ingredient list.
export function howMuch(lines, kind) {
  const label = LABELS[kind], common = commonWords(lines, kind);
  let titled;
  if (label.style === "joined") {
    const text = squash(lines.join(""));
    titled = label.titles.some(t => text.includes(t) || (t.length > 2 && close(t, text)));
  } else {
    const text = plain(lines.join(" ")), words = wordsIn(text);
    titled = label.titles.some(t => pattern(t).test(text) || (t.length >= 8 && [...words].some(w => mistakes(plain(t), w, false) <= 1)));
  }
  // With letters from A to Z, two words of ONE language, so an unknown language is never called halal.
  if (titled && common >= (label.style === "joined" ? 1 : 2)) return "all";
  return common >= 3 ? "part" : "nothing";
}
export const hasIngredients = (lines, kind) => howMuch(lines, kind) !== "nothing";

// Do two photos show the same product? Photos taken around a can share pieces of text.
// Returns the part of the shorter text that is also in the other one, from 0 to 1.
export function overlap(a, b) {
  const pieces = lines => {
    const found = new Set();
    for (const line of lines) {
      const text = squash(line).toLowerCase(), n = /[a-zа-я]/.test(text) ? 8 : 5;
      for (let i = 0; i + n <= text.length; i++) found.add(text.slice(i, i + n));
    }
    return found;
  };
  const [p, q] = [pieces(a), pieces(b)].sort((x, y) => x.size - y.size);
  return p.size < 12 ? 0 : [...p].filter(x => q.has(x)).length / p.size;
}
