// Title clean-up for the cinema scraper. Pure functions, no network.
//
//   parseTitle            raw scraped title -> { title, tags, year, unknownPrefix }
//                         e.g. "DUNE: PART THREE - IMAX 70MM"
//                           -> { title: "Dune: Part Three", tags: ["IMAX", "70mm"] }
//   splitDoubleFeature    raw scraped title -> its two films, or null
//   generateQueryVariants clean title -> TMDB searches to try
//   scoreCandidate        how well a TMDB result matches the clean title
//   isSameTitle           true when two titles differ only in case/punctuation/accents

const fs = require('fs');
const path = require('path');
const { distance } = require('fastest-levenshtein');

const DEFAULT_RULES_PATH = path.join(__dirname, '..', 'data', 'title-rules.json');

// A broken rules file should stop the scrape, not silently degrade every title.
function loadTitleRules(rulesPath = DEFAULT_RULES_PATH) {
  const raw = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
  return {
    festivals: raw.festivals || {},
    seriesPrefixes: raw.seriesPrefixes || [],
    acronyms: raw.acronyms || []
  };
}

// ============================================================================
// QUALIFIERS: things cinemas bolt onto a title that aren't part of it
// ============================================================================

const LANGUAGES = 'mandarin|cantonese|korean|japanese|vietnamese|thai|hindi|tamil|telugu|malayalam|kannada|' +
  'punjabi|bengali|marathi|gujarati|urdu|nepali|sinhala|indonesian|malay|tagalog|filipino|french|german|' +
  'italian|spanish|portuguese|greek|turkish|arabic|persian|farsi|hebrew|russian|ukrainian|polish|english';

// [pattern, tag, safeWithoutSeparator]. A null tag is recognised but not shown.
// "safe" ones may be stripped from the end of a title with no dash or brackets
// ("Dunkirk in 70mm"); the rest could be real title words ("Final Cut").
const QUALIFIERS = [
  [/\bimax\b/i, 'IMAX', true],
  [/\b70\s?mm\b/i, '70mm', true],
  [/\b35\s?mm\b/i, '35mm', true],
  [/\b16\s?mm\b/i, '16mm', true],
  [/\b3-?d\b/i, '3D', true],
  [/\b2d\b/i, null, true],
  [/\b4k laser\b/i, '4K Laser', true],
  [/\b4k\b/i, '4K', true],
  [/\b2k\b/i, null, true],
  [/\bhfr\b/i, 'HFR', true],
  [/\bdolby (?:atmos|vision|cinema)\b/i, m => titleCase(m[0], []), true],
  [/\b(\d+(?:st|nd|rd|th)) anniversary\b/i, m => `${m[1].toLowerCase()} Anniversary`, true],
  [/\b(?:(?:filmmaker|director|cast|post-film|live) )?q\s?(?:&|and|\+)\s?a\b/i, 'Q&A', true],
  [/\b(?:(?:mums|babes) (?:&|and) )?bubs\b/i, 'Bubs session', true],
  [/\bsing[- ]?along\b/i, 'Sing-along', true],
  [/\banniversary\b/i, 'Anniversary', false],
  [/\b(?:cry ?baby|babes in arms)\b/i, 'Bubs session', false],
  [/\bdouble (?:feature|bill)\b/i, 'Double feature', false],
  [/\bdirector['’]?s cut\b/i, "Director's Cut", false],
  [/\bfinal cut\b/i, 'Final Cut', false],
  [/\bextended (?:cut|edition|version)\b/i, 'Extended', false],
  [/\btheatrical (?:cut|version)\b/i, 'Theatrical Cut', false],
  [/\b(?:restoration|restored|remaster(?:ed)?)\b/i, 'Restored', false],
  [/\bre-?(?:release|issue)\b/i, 'Re-release', false],
  [/\bencore\b/i, 'Encore', false],
  [/\b(?:preview|advance screening|sneak peek)\b/i, 'Preview', false],
  [/\bretro classix\b/i, 'Retro Classix', false],
  [/\bsubbed\b/i, 'Subtitled', false],
  [/\bdubbed\b/i, 'Dubbed', false],
  [/\beng(?:lish)?\.? sub(?:s|bed|titles|titled)?\b/i, 'Eng subs', false],
  [new RegExp(`\\b(?:${LANGUAGES})\\b`, 'i'), m => titleCase(m[0], []), false]
];

// Words that mean nothing on their own next to a qualifier ("70mm PRINT").
const FILLER = /\b(?:print|presentation|screening|session|release|version|digital|special|event|with bonus footage|in|on|with|film|and|the|new)\b|[&+,/.\s]/gi;

// Returns the tags if `text` consists solely of qualifiers, otherwise null.
function readQualifiers(text, safeOnly = false) {
  const tags = [];
  let rest = text;
  let matched = false;
  for (const [pattern, tag, safe] of QUALIFIERS) {
    if (safeOnly && !safe) continue;
    const m = rest.match(pattern);
    if (!m) continue;
    matched = true;
    rest = rest.replace(pattern, ' ');
    const label = typeof tag === 'function' ? tag(m) : tag;
    if (label) tags.push({ label, at: text.search(pattern) });
  }
  if (!matched || rest.replace(FILLER, '') !== '') return null;
  return tags.sort((a, b) => a.at - b.at).map(t => t.label);
}

// Text inside trailing brackets or after a trailing dash.
function readSuffix(text) {
  const tags = readQualifiers(text);
  if (tags) return tags;
  const presents = text.match(/^(.{2,40}) presents$/i);
  if (presents) return [`${presents[1]} presents`];
  if (/\bre-?release$/i.test(text)) return ['Re-release'];
  return null;
}

// ============================================================================
// PARSING
// ============================================================================

function parseTitle(rawTitle, rules, now = new Date()) {
  const tags = [];
  let year = null;
  let unknownPrefix = null;
  let t = decodeEntities(rawTitle || '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();

  for (let next = readPrefix(t, rules, now); next; next = readPrefix(t, rules, now)) {
    t = next.rest;
    tags.push(next.tag);
    if (next.unknownPrefix) unknownPrefix = next.unknownPrefix;
  }

  // Found from the outside in, so collect then reverse to keep reading order.
  const suffixTags = [];
  for (let next = readEnding(t); next; next = readEnding(t)) {
    t = next.rest;
    suffixTags.unshift(...next.tags);
    if (next.year) year = next.year;
  }
  tags.push(...suffixTags);

  if (isAllCaps(t)) t = titleCase(t, rules.acronyms);
  t = moveTrailingArticle(t);

  return { title: t, tags: [...new Set(tags)], year, unknownPrefix };
}

function readPrefix(t, rules, now) {
  for (const [code, label] of Object.entries(rules.festivals)) {
    // "GER26 X", "GER26 - X", "MIFF 2026: X", "FFFA: X", "GER X"
    const m = t.match(new RegExp(`^${escapeRegex(code)}(?:\\s?(?:20)?\\d{2}(?=[\\s:–—-]))?\\s*(?:[-–—:]\\s*|\\s)(?=\\S)(.+)$`));
    if (m && !isAllCaps(t)) return { rest: m[1], tag: label };
    if (m && /^[A-Z]+\s?(?:20)?\d{2}/.test(t)) return { rest: m[1], tag: label };
  }

  for (const series of rules.seriesPrefixes) {
    const m = t.match(new RegExp(`^${escapeRegex(series)}\\s*:\\s*(.+)$`, 'i'));
    if (m) return { rest: m[1], tag: series };
  }

  // "Umbrella Presents: X", "ACC Presents… X"
  const presents = t.match(/^([^:]{2,40}?) presents\s*(?::|…|\.{3})\s*(.+)$/i);
  if (presents) return { rest: presents[2], tag: `${presents[1]} presents` };

  // "Nordic Film Festival Closing Night: X"
  const festival = t.match(/^([^:]{3,50} film festival)(?: \d{4})?(?: (?:opening|closing) night)?\s*:\s*(.+)$/i);
  if (festival) return { rest: festival[2], tag: festival[1] };

  // A festival code we don't know yet. Requires a plausible two-digit year so
  // real titles ("AK47 Story") aren't mistaken for one.
  const unknown = t.match(/^([A-Z]{2,5})(\d{2})\s*(?:[-–—:]\s*|\s)(?=\S)(.+)$/);
  if (unknown && Math.abs(Number(unknown[2]) - (now.getFullYear() % 100)) <= 1) {
    const code = unknown[1] + unknown[2];
    return { rest: unknown[3], tag: code, unknownPrefix: code };
  }
  return null;
}

function readEnding(t) {
  // Trailing brackets: "(1995)", "(Mandarin, Eng Sub)", "[M]"
  const bracket = t.match(/^(.+?)\s*[([]([^()[\]]*)[)\]]$/);
  if (bracket) {
    const [, rest, inner] = bracket;
    const y = inner.trim().match(/^((?:18|19|20)\d{2})(?:\s*[-–]\s*\d{4})?$/);
    if (y) return { rest, tags: [], year: y[1] };
    if (/^(?:G|PG|M|MA ?15\+|R ?18\+|E|CTC|TBC)$/.test(inner.trim())) return { rest, tags: [] };
    const tags = readSuffix(inner.trim());
    if (tags) return { rest, tags };
    return null;
  }

  // Trailing dash, plus or colon: "- 70mm Print", "-35mm", "+ Q&A", ": Final Cut"
  const sep = t.match(/^(.+)(?:\s[-–—]\s*|[-–—]\s|\s\+\s|:\s)(.+)$/);
  if (sep) {
    const tags = readSuffix(sep[2].trim());
    if (tags) return { rest: sep[1].trim(), tags };
  }

  // Nothing separating it: "Dunkirk in 70mm", "The Fox BUBS", "Shrek 25th Anniversary"
  const words = t.split(' ');
  for (let i = 1; i < words.length; i++) {
    const tags = readQualifiers(words.slice(i).join(' '), true);
    if (!tags) continue;
    const rest = words.slice(0, i).join(' ');
    if (/^(?:the|a|an|in|on)$/i.test(rest)) return null;
    return { rest, tags };
  }
  return null;
}

// ============================================================================
// DOUBLE FEATURES
// ============================================================================

const NUMERAL = '(?:\\d+|one|two|three|four|five|i{1,3}|iv|v)';

// Things that come with a film but aren't a second one: "X + Drag Bingo"
const EXTRAS = /\b(?:q\s?(?:&|and|\+)\s?a|intro(?:duction)?|panel|talk|discussion|conversation|shorts?|live|dj|party|drinks|trivia|quiz|bingo|karaoke|shadow cast|performance|concert|workshop)\b/i;

// Reads a title as two films: "Casablanca + Maltese Falcon, The". This is only a
// guess, since "Romeo + Juliet" is one film, so the caller must check that both
// halves are real films and the whole isn't.
function splitDoubleFeature(rawTitle) {
  const whole = decodeEntities(rawTitle || '').replace(/\s+/g, ' ').trim();
  const t = whole.replace(/\s*(?:[-–—:]\s*)?[([]?\bdouble (?:feature|bill)\b[)\]]?$/i, '');
  const labelled = t !== whole;

  // "Dune: Part One & Two"
  const parts = t.match(new RegExp(`^(.+ (?:part|vol(?:ume|\\.)?|chapter)) (${NUMERAL}) ?(?:&|\\+|and) ?(${NUMERAL})$`, 'i'));
  if (parts) return [`${parts[1]} ${parts[2]}`, `${parts[1]} ${parts[3]}`];

  const onPlus = t.split(/\s*\+\s+/); // "Yojimbo+ Sanjuro", but not "2+2=5"
  // "Shrek and Shrek 2": the second starts with the first one's name
  const sequel = t.match(/^((.+?)(?: \(\d{4}\))?) (?:and|&) (\2\b.+)$/i);
  const onAnd = t.split(/ (?:and|&) /i); // too common in titles to trust unlabelled
  let halves = null;
  if (onPlus.length === 2) halves = onPlus;
  else if (sequel) halves = [sequel[1], sequel[3]];
  else if (labelled && onAnd.length === 2) halves = onAnd;
  if (!halves || halves.some(h => !h || EXTRAS.test(h))) return null;
  return halves;
}

function decodeEntities(s) {
  const named = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', hellip: '…', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => named[n.toLowerCase()] || m);
}

function isAllCaps(s) {
  return /\p{Lu}/u.test(s) && !/\p{Ll}/u.test(s);
}

const MINOR_WORDS = new Set([
  'a', 'an', 'the', 'and', 'but', 'or', 'nor', 'for', 'so', 'yet',
  'as', 'at', 'by', 'from', 'in', 'of', 'on', 'to', 'up', 'via', 'vs', 'with'
]);

function titleCase(s, acronyms) {
  const words = s.split(/\s+/);
  return words.map((word, i) => {
    const bare = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}.]+$/gu, '');
    const acronym = acronyms.find(a => a.toUpperCase() === bare.toUpperCase());
    if (acronym) return word.replace(bare, acronym);
    if (/^(?=.{2})(?:X{0,3})(?:IX|IV|V?I{0,3})$/.test(bare)) return word; // II, VIII, XIV

    const lower = word.toLowerCase();
    const startsPhrase = i === 0 || /[:!?–—-]$/.test(words[i - 1]) || /^[(["“‘]/.test(word);
    if (!startsPhrase && i !== words.length - 1 && MINOR_WORDS.has(lower)) return lower;
    return lower
      .replace(/(^|[-/])([^\p{L}\p{N}]*)(\p{L})/gu, (_, sep, punct, ch) => sep + punct + ch.toUpperCase())
      .replace(/^(O|D)(['’])(\p{L})/u, (_, p, apos, ch) => p + apos + ch.toUpperCase());
  }).join(' ');
}

// "Holiday, The" -> "The Holiday"
function moveTrailingArticle(s) {
  const m = s.match(/^(.+),\s+(the|a|an|La|Le|Les|El|Il|Der|Die|Das)$/) || s.match(/^(.+),\s+(the|a|an)$/i);
  if (!m) return s;
  return `${m[2].charAt(0).toUpperCase()}${m[2].slice(1).toLowerCase()} ${m[1]}`;
}

// ============================================================================
// TMDB MATCHING
// ============================================================================

// Other ways the same film might be written. Safe to compare titles against.
function titleAliases(title) {
  const aliases = [title];
  const add = s => { if (s && s.length > 1 && !aliases.includes(s)) aliases.push(s); };
  add(title.replace(/\s*[([][^()[\]]*[)\]]$/, ''));                  // "Calle Málaga (Malaga Street)"
  add(title.replace(/^(?:Disney|Marvel)(?: Studios)?['’]s? /i, '')); // "Disney's Hexed"
  add(title.replace(/^NT\s+Live: /i, 'National Theatre Live: '));
  return aliases;
}

function generateQueryVariants(title) {
  const variants = new Map();
  const add = (q, why) => { if (q.length > 1 && !variants.has(q)) variants.set(q, why); };
  titleAliases(title).forEach((q, i) => add(q, i === 0 ? 'as-is' : 'alias'));
  // Needs spaces around the dash, so Spider-Man and WALL-E are left alone.
  const parts = title.split(/\s[-–—]\s/);
  if (parts.length > 1) parts.forEach(p => add(p.trim(), 'dash-split'));
  for (const [q] of [...variants]) add(unaccent(q), 'unaccented');
  return [...variants].map(([q, why]) => ({ q, why }));
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unaccent(s) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function normalizeForCompare(s) {
  return unaccent((s || '').toLowerCase())
    .replace(/&/g, ' and ')
    .replace(/['’‘]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function isSameTitle(a, b) {
  const squash = s => normalizeForCompare(s).replace(/ /g, '');
  const x = squash(a);
  return x !== '' && x === squash(b);
}

// Use TMDB's spelling so a film reads the same at every cinema, but only when
// it is plainly the same title. A fuzzy match never renames a listing.
function displayTitle(title, tmdbTitle) {
  if (!tmdbTitle || !titleAliases(title).some(a => isSameTitle(a, tmdbTitle))) return title;
  if (isAllCaps(tmdbTitle) && !isAllCaps(title)) return title; // TMDB has "LA BOLA NEGRA"
  return tmdbTitle.replace(/[‘’]/g, "'");
}

const sequelNumbers = s => (normalizeForCompare(s).match(/\b(?:\d+|ii|iii|iv|vi|vii|viii|ix)\b/g) || []).join();

function scoreCandidate(candidate, title, knownYear = null, now = new Date()) {
  const released = candidate.release_date || candidate.first_air_date || '';
  const names = [candidate.title, candidate.original_title, candidate.name].filter(Boolean);

  let similarity = 0;
  for (const alias of titleAliases(title)) {
    for (const name of names) {
      const a = normalizeForCompare(name);
      const b = normalizeForCompare(alias);
      let s = isSameTitle(name, alias) ? 1 : 1 - distance(a, b) / (Math.max(a.length, b.length) || 1);
      // "Toy Story 4" is one letter away from "Toy Story 5" but the wrong film.
      if (sequelNumbers(name) !== sequelNumbers(alias)) s -= 0.4;
      similarity = Math.max(similarity, s);
    }
  }

  let yearPenalty = 0;
  let recencyBonus = 0;
  if (knownYear && released) {
    if (Math.abs(parseInt(released, 10) - parseInt(knownYear, 10)) > 1) yearPenalty = 0.3;
  } else if (released) {
    // With no year given, a same-named film in cinemas now is the likely one.
    const ageDays = (now - new Date(released)) / 86400000;
    if (ageDays > -120 && ageDays < 400) recencyBonus = 0.06;
  }
  const popularityBonus = Math.min(0.05, Math.max(0, candidate.popularity || 0) / 400);

  // rank orders candidates; score (0-1) is compared to the confidence thresholds.
  const rank = similarity - yearPenalty + recencyBonus + popularityBonus;
  return { score: Math.max(0, Math.min(1, similarity - yearPenalty)), rank };
}

module.exports = {
  loadTitleRules,
  parseTitle,
  splitDoubleFeature,
  displayTitle,
  generateQueryVariants,
  scoreCandidate,
  isSameTitle
};
