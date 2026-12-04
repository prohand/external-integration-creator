// -----------------------------------------------------------------------------
// Checks the translations of the interface (public/):
//   - every text given to t() / tn() / tParts() has its English version in locales/en.js;
//   - every English text is still used, with the same {placeholders};
//   - lists the texts that look French but are not given to t() (--loose: hints).
//
//   node scripts/i18n-check.js            → missing / unused / placeholders
//   node scripts/i18n-check.js --loose    → also the texts that look untranslated
//   node scripts/i18n-check.js --loose public/views/mine.js   → one file only
// -----------------------------------------------------------------------------

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = join(ROOT, 'public');
const SRC = join(ROOT, 'src');
const SKIP_DIRS = new Set(['fonts', 'locales']);
// Files without interface text (or not translated: the service worker, the QR code builder).
const SKIP_FILES = new Set(['sw.js', 'qr.js', 'i18n.js', 'i18n-core.js']);
// Browser: t(), tn(), tParts(). Server (src/): msg(), msgn().
// inLang() / inLangN(): texts written on GitHub in the language of the settings.
const CALLS = { public: ['t', 'tn', 'tParts'], src: ['msg', 'msgn', 'inLang', 'inLangN'] };
const PLURAL = new Set(['tn', 'msgn', 'inLangN']);
// Arguments before the text(s): tn(n, …), inLang(lang, …), inLangN(lang, n, …).
const SKIP = { tn: 1, msgn: 1, inLang: 1, inLangN: 2 };

export function listFiles(dir) {
  if (!dir) return [...listFiles(PUBLIC), ...listFiles(SRC)];
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!SKIP_DIRS.has(name)) out.push(...listFiles(path));
    } else if (name.endsWith('.js') && !SKIP_FILES.has(name)) out.push(path);
  }
  return out.sort();
}

// --- a small JavaScript tokenizer (strings, templates, regexps, comments) ------

const REGEX_AFTER_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof']);

function unescape(raw) {
  return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r?\n|.)/g, (all, e) => {
    if (e[0] === 'u') return String.fromCodePoint(parseInt(e[1] === '{' ? e.slice(2, -1) : e.slice(1), 16));
    if (e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e === '\n' || e === '\r\n') return '';
    return { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' }[e] ?? e;
  });
}

/**
 * Tokens: { type: 'str' | 'tpl' | 'word' | 'num' | 'punct', value, line, plain }.
 * A template gives one 'tpl' token (plain: no ${}), then the tokens of its ${…} parts.
 */
export function tokenize(src) {
  const tokens = [];
  let i = 0;
  let line = 1;
  // `out`: the tokens of the code being read (the file, or one ${…} of a template)
  const regexAllowed = (out) => {
    const prev = out.findLast((tk) => !tk.inner) ?? null;
    if (!prev) return true;
    if (prev.type === 'punct') return !/^[)\]]$/.test(prev.value);
    if (prev.type === 'word') return REGEX_AFTER_WORDS.has(prev.value);
    return false;
  };

  function readTemplate(depthTokens) {
    // at the backtick
    const startLine = line;
    i += 1;
    let raw = '';
    let plain = true;
    const parts = [];
    while (i < src.length && src[i] !== '`') {
      if (src[i] === '\\') {
        raw += src.slice(i, i + 2);
        if (src[i + 1] === '\n') line += 1;
        i += 2;
        continue;
      }
      if (src[i] === '$' && src[i + 1] === '{') {
        plain = false;
        raw += '${…}';
        i += 2;
        const inner = [];
        readCode(inner, true);
        parts.push(...inner);
        i += 1; // the closing }
        continue;
      }
      if (src[i] === '\n') line += 1;
      raw += src[i];
      i += 1;
    }
    i += 1;
    depthTokens.push({ type: 'tpl', value: plain ? unescape(raw) : raw, line: startLine, plain });
    for (const p of parts) depthTokens.push({ ...p, inner: true });
  }

  function readCode(out, untilBrace) {
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === '\n') {
        line += 1;
        i += 1;
      } else if (/\s/.test(c)) i += 1;
      else if (c === '/' && src[i + 1] === '/') {
        while (i < src.length && src[i] !== '\n') i += 1;
      } else if (c === '/' && src[i + 1] === '*') {
        const end = src.indexOf('*/', i + 2);
        const stop = end < 0 ? src.length : end + 2;
        line += (src.slice(i, stop).match(/\n/g) ?? []).length;
        i = stop;
      } else if (c === '"' || c === "'") {
        const startLine = line;
        let j = i + 1;
        while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
        out.push({ type: 'str', value: unescape(src.slice(i + 1, j)), line: startLine });
        i = j + 1;
      } else if (c === '`') readTemplate(out);
      else if (c === '/' && regexAllowed(out)) {
        let j = i + 1;
        let inClass = false;
        while (j < src.length && (inClass || src[j] !== '/')) {
          if (src[j] === '\\') j += 1;
          else if (src[j] === '[') inClass = true;
          else if (src[j] === ']') inClass = false;
          j += 1;
        }
        j += 1;
        while (/[a-z]/i.test(src[j] ?? '')) j += 1;
        out.push({ type: 'regex', value: src.slice(i, j), line });
        i = j;
      } else if (/[A-Za-z_$]/.test(c)) {
        let j = i;
        while (/[\w$]/.test(src[j] ?? '')) j += 1;
        out.push({ type: 'word', value: src.slice(i, j), line });
        i = j;
      } else if (/[0-9]/.test(c)) {
        let j = i;
        while (/[\w.]/.test(src[j] ?? '')) j += 1;
        out.push({ type: 'num', value: src.slice(i, j), line });
        i = j;
      } else {
        if (untilBrace) {
          if (c === '{') depth += 1;
          if (c === '}') {
            if (depth === 0) return;
            depth -= 1;
          }
        }
        // ?. and ... as one token; the others one character
        const three = src.slice(i, i + 3);
        const two = src.slice(i, i + 2);
        const value = three === '...' ? three : two === '?.' && !/[0-9]/.test(src[i + 2] ?? '') ? two : c;
        out.push({ type: 'punct', value, line });
        i += value.length;
      }
    }
  }

  readCode(tokens, false);
  return tokens;
}

const isText = (tk) => tk && (tk.type === 'str' || (tk.type === 'tpl' && tk.plain));

/** The texts given to t() and tn(), and the tokens they come from. */
export function extractCalls(tokens, names = CALLS.public) {
  const keys = [];
  const used = new Set();
  const bad = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const tk = tokens[k];
    if (tk.type !== 'word' || !names.includes(tk.value)) continue;
    const before = tokens[k - 1];
    if (before?.type === 'punct' && (before.value === '.' || before.value === '?.')) continue;
    if (before?.type === 'word' && before.value === 'function') continue;
    if (tokens[k + 1]?.value !== '(') continue;
    let p = k + 2;
    // skip the arguments before the text (number, language): each up to its comma at this depth
    for (let skip = SKIP[tk.value] ?? 0; skip > 0; skip -= 1) {
      let depth = 0;
      while (p < tokens.length) {
        const v = tokens[p].type === 'punct' ? tokens[p].value : null;
        if (v === '(' || v === '[' || v === '{') depth += 1;
        else if (v === ')' || v === ']' || v === '}') depth -= 1;
        else if (v === ',' && depth === 0) break;
        p += 1;
      }
      p += 1;
    }
    if (PLURAL.has(tk.value)) {
      for (const at of [p, p + 2]) {
        if (!isText(tokens[at])) bad.push({ line: tk.line, why: `${tk.value}() attend deux textes fixes` });
        else {
          keys.push({ key: tokens[at].value, line: tokens[at].line });
          used.add(tokens[at]);
        }
      }
      continue;
    }
    if (!isText(tokens[p])) {
      bad.push({ line: tk.line, why: `${tk.value}() attend un texte fixe (pas de \${…} ni de variable)` });
      continue;
    }
    keys.push({ key: tokens[p].value, line: tokens[p].line });
    used.add(tokens[p]);
  }
  return { keys, used, bad };
}

// --- texts that look French but are not given to t() ------------------------------

const FRENCH_WORDS = new Set(
  ('le la les de des du un une et ou à au aux pour sur dans est sont pas ne avec vous votre vos ce cette ces qui que ' +
    'par plus sans en il elle on nous leur leurs son sa ses mon ma mes été être fait rien tout tous déjà encore ici').split(' '),
);
const BRANDS = new Set(['GitHub', 'Claude', 'Gladys', 'Gladys Assistant', 'Docker', 'External Integration Studio', 'OK', 'Pangolin']);

export function looksFrench(text) {
  const s = text.trim();
  if (!s || BRANDS.has(s)) return false;
  if (/[àâçéèêëîïôûùüÿœ«»’]/i.test(s)) return true;
  const words = s.toLowerCase().split(/[\s'’]+/);
  if (words.some((w) => FRENCH_WORDS.has(w)) && words.length >= 2 && /[a-z] [a-z]/i.test(s)) return true;
  // A capitalised word or two (« Annuler », « Mes intégrations »): a label
  return /^[A-Z][a-z]{2,}(?: [a-z]+)*[.…!?:]?$/.test(s);
}

// --- index.html ----------------------------------------------------------------------

export function htmlKeys(html) {
  const keys = [];
  const re = /<(\w+)((?:\s[^>]*?)?\sdata-i18n(?:[\s=][^>]*)?)>([^<]*)/g;
  for (const m of html.matchAll(re)) {
    const line = html.slice(0, m.index).split('\n').length;
    const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    for (const a of m[2].matchAll(/\s(title|aria-label|alt)="([^"]+)"/g)) keys.push({ key: decode(a[2]), line });
    if (m[3].trim()) keys.push({ key: decode(m[3].trim()), line });
  }
  return keys;
}

// --- the check ------------------------------------------------------------------------

const norm = (s) => String(s).replace(/[  ]/g, ' ');
const holes = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');

export async function check({ files = listFiles(), loose = false } = {}) {
  const { default: EN } = await import(pathToFileURL(join(PUBLIC, 'locales', 'en.js')).href);
  const english = new Map(Object.entries(EN).map(([k, v]) => [norm(k), { k, v }]));
  const problems = [];
  const hints = [];
  const seen = new Set();

  const all = [];
  for (const file of files) {
    const rel = relative(ROOT, file);
    const tokens = tokenize(readFileSync(file, 'utf8'));
    const { keys, used, bad } = extractCalls(tokens, file.startsWith(SRC) ? CALLS.src : CALLS.public);
    for (const b of bad) problems.push(`${rel}:${b.line}  ${b.why}`);
    for (const { key, line } of keys) all.push({ key, where: `${rel}:${line}` });
    if (loose) {
      for (const tk of tokens) {
        if (!isText(tk) && tk.type !== 'tpl') continue;
        if (used.has(tk)) continue;
        if (looksFrench(tk.type === 'tpl' ? tk.value.replace(/\$\{…\}/g, ' ') : tk.value)) hints.push(`${rel}:${tk.line}  ${JSON.stringify(tk.value).slice(0, 110)}`);
      }
    }
  }
  const html = join(PUBLIC, 'index.html');
  for (const { key, line } of htmlKeys(readFileSync(html, 'utf8'))) all.push({ key, where: `public/index.html:${line}` });

  for (const { key, where } of all) {
    seen.add(norm(key));
    const entry = english.get(norm(key));
    if (!entry) problems.push(`${where}  pas de texte anglais pour ${JSON.stringify(key)}`);
    else if (holes(key) !== holes(entry.v)) problems.push(`${where}  {…} différents en anglais pour ${JSON.stringify(key)}`);
  }
  const partial = files.length !== listFiles().length;
  const unused = partial ? [] : [...english.values()].filter(({ k }) => !seen.has(norm(k))).map(({ k }) => k);
  for (const k of unused) problems.push(`locales/en.js  texte plus utilisé : ${JSON.stringify(k)}`);
  for (const [k, v] of Object.entries(EN)) if (typeof v !== 'string' || !v.trim()) problems.push(`locales/en.js  texte anglais vide pour ${JSON.stringify(k)}`);
  return { problems, hints, count: seen.size };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const loose = args.includes('--loose');
  const only = args.filter((a) => !a.startsWith('--')).map((a) => join(ROOT, a));
  const { problems, hints, count } = await check({ files: only.length ? only : undefined, loose });
  for (const p of problems) console.log(`✗ ${p}`);
  if (loose) for (const h of hints) console.log(`? ${h}`);
  console.log(`${count} textes traduits, ${problems.length} problème(s)${loose ? `, ${hints.length} texte(s) à vérifier` : ''}.`);
  process.exitCode = problems.length ? 1 : 0;
}
