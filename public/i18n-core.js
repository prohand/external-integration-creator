// -----------------------------------------------------------------------------
// Translation engine shared by the browser (i18n.js) and the server (src/i18n.js,
// for the push notifications). No DOM, no Node API.
//
// Keys are French texts with {placeholders}. Two ways to translate:
//   - text(key, vars): the key is known (t() in the browser);
//   - filled(text): a French text ALREADY filled by the server (« Dépôt gladys-x
//     créé »): it is matched against the keys with {…} (« Dépôt {repo} créé »),
//     the parts found are translated too when they are known texts, then put
//     into the English version. Unknown text comes back unchanged.
// -----------------------------------------------------------------------------

// Keys compared without their non-breaking spaces (French typography: « texte : »).
export const norm = (s) => String(s).replace(/[  ]/g, ' ');

export function fill(text, vars) {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (all, name) => (Object.hasOwn(vars, name) ? String(vars[name] ?? '') : all));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * dict: every known text (exact matches). shapes: the texts searched by their
 * shape in filled() — the server's only: the browser's own keys (« {day} à {time} »,
 * « {n} en cours »…) would catch pieces of server messages.
 */
export function makeTranslator(dict, shapes = dict) {
  const exact = new Map(Object.entries(dict).map(([fr, en]) => [norm(fr), en]));
  const patterns = [];
  for (const [fr, en] of Object.entries(shapes)) {
    const parts = norm(fr).split(/(\{\w+\})/).filter((p) => p !== '');
    const names = parts.filter((p) => /^\{\w+\}$/.test(p)).map((p) => p.slice(1, -1));
    if (!names.length) continue;
    const literal = parts.filter((p) => !/^\{\w+\}$/.test(p)).join('');
    const re = new RegExp(`^${parts.map((p) => (/^\{\w+\}$/.test(p) ? '([\\s\\S]*?)' : escapeRe(p))).join('')}$`);
    const prefix = /^\{\w+\}$/.test(parts[0]) ? '' : parts[0];
    const weight = literal.replace(/\s/g, '').length;
    // « {a} : {b} »: no word of its own (generic): only for a whole message, not for
    // the parts of another one (they may be content from GitHub: « Réponse : x : y »).
    const generic = !/\p{L}/u.test(literal);
    if (weight) patterns.push({ re, names, en, prefix, weight, generic }); // never « {x} » alone
  }
  // The most precise first: « Dépôt {repo} créé » before « {a} : {b} ».
  patterns.sort((a, b) => b.weight - a.weight);

  const text = (key, vars) => fill(exact.get(norm(key)) ?? key, vars);

  function filled(value, depth = 0) {
    if (typeof value !== 'string' || !value.trim()) return value;
    const s = norm(value);
    const known = exact.get(s.trim());
    if (known !== undefined) return s.match(/^\s*/)[0] + known + s.match(/\s*$/)[0];
    if (depth > 3) return value;
    // Several lines: each one on its own (a list of results, « ✓ … », « ✗ … »).
    if (s.includes('\n')) {
      const lines = value.split('\n');
      if (lines.length > 1) return lines.map((l) => filled(l, depth + 1)).join('\n');
    }
    // A result line: its mark kept, the rest translated (« ✓ Dépôt créé »).
    const mark = /^\s*[✓✗•–-]\s+/.exec(s)?.[0];
    if (mark) {
      const rest = filled(s.slice(mark.length), depth + 1);
      if (rest !== s.slice(mark.length)) return mark + rest;
    }
    for (const p of patterns) {
      // Inside another message (depth > 0), the part may be content (a forum excerpt,
      // a comment): only the shapes precise enough, not « {what} effacé ».
      if (depth > 0 && (p.generic || p.weight < 5 || (!p.prefix && p.weight < 8))) continue;
      if (p.prefix && !s.startsWith(p.prefix)) continue;
      const m = p.re.exec(s);
      if (!m) continue;
      const vars = {};
      p.names.forEach((name, i) => {
        vars[name] = filled(m[i + 1], depth + 1);
      });
      return fill(p.en, vars);
    }
    return value;
  }

  return { text, filled };
}
