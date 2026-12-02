// How closely a job title has to match a pinned role title / search keyword.
//
// The level is a 1–5 scale chosen in the app ("Match closeness"):
//   1  Very loose  any ONE of the words, in any form or with a similar meaning
//   2  Loose       ALL the words, in any form or with a similar meaning   (Project Manager ≈ Programme Director)
//   3  Balanced    ALL the words, in any word form                        (Project Manager ≈ Project Management Lead)
//   4  Close       ALL the words, written almost as typed (plurals / prefixes only). This was the only rule before.
//   5  Exact       the exact phrase, words next to each other, in order
// Small filler words (of, the, and, för, och …) are ignored on levels 1–3, so "Head of Delivery" also finds "Head Delivery Lead".

const DEFAULT_LEVEL = 4; // what an older app version (which doesn't send a level) always got

const STOP_WORDS = new Set(["of", "the", "and", "for", "to", "in", "at", "a", "an", "or", "&", "och", "för", "i", "på", "med", "av", "till", "en", "ett", "som", "eller"]);

// Words that mean roughly the same thing in a job title (English + Swedish). Used on levels 1–2 only.
const SYNONYM_GROUPS = [
  ["manager", "director", "head", "lead", "leader", "chief", "chef", "ledare"],
  ["project", "program", "programme", "portfolio", "projekt"],
  ["delivery", "implementation", "execution", "leverans"],
  ["engineer", "developer", "utvecklare", "ingenjör"],
  ["senior", "principal", "sr"],
  ["consultant", "advisor", "adviser", "konsult"],
  ["analyst", "analytiker"],
  ["transformation", "change", "förändring"],
  ["operations", "operational", "ops", "drift"],
  ["product", "produkt"],
];

function words(str) { return String(str || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []; }
function significantWords(str) {
  const all = words(str);
  const sig = all.filter((w) => !STOP_WORDS.has(w));
  return sig.length ? sig : all;
}

// Level 4's rule: same word, or one is the start of the other (plurals, "solution" / "solutions"). Skipped under 3 letters.
function wordMatchesNear(a, b) {
  if (a === b) return true;
  if (a.length < 3 || b.length < 3) return false;
  return a.startsWith(b) || b.startsWith(a);
}
function commonPrefixLength(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}
// Level 3's rule: also another form of the same word ("manager" / "management", "analyst" / "analysis").
function wordMatchesForm(a, b) {
  if (wordMatchesNear(a, b)) return true;
  const shorter = Math.min(a.length, b.length);
  return shorter >= 5 && commonPrefixLength(a, b) >= Math.max(5, Math.ceil(shorter * 0.7));
}
// Levels 1–2: also a word with a similar meaning.
function wordMatchesMeaning(a, b) {
  if (wordMatchesForm(a, b)) return true;
  return SYNONYM_GROUPS.some((g) => g.some((m) => wordMatchesForm(a, m)) && g.some((m) => wordMatchesForm(b, m)));
}

function keywordMatchesLevel(title, keyword, level) {
  const lv = [1, 2, 3, 4, 5].includes(Number(level)) ? Number(level) : DEFAULT_LEVEL;
  if (lv === 5) { // the phrase, consecutive words in order
    const kw = words(keyword), tw = words(title);
    if (!kw.length) return false;
    for (let i = 0; i + kw.length <= tw.length; i++) if (kw.every((w, j) => tw[i + j] === w)) return true;
    return false;
  }
  if (lv === 4) { // all words, nearly as typed (the original rule; filler words count)
    const kw = words(keyword), tw = words(title);
    return kw.length > 0 && kw.every((k) => tw.some((t) => wordMatchesNear(t, k)));
  }
  const kw = significantWords(keyword), tw = words(title);
  if (!kw.length) return false;
  const match = lv === 3 ? wordMatchesForm : wordMatchesMeaning;
  const hit = (k) => tw.some((t) => match(t, k));
  return lv === 1 ? kw.some(hit) : kw.every(hit);
}

module.exports = { keywordMatchesLevel, DEFAULT_LEVEL, significantWords, words };
