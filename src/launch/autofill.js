// -----------------------------------------------------------------------------
// One-click launch: every field of the launch form filled from the tracker
// idea. Claude writes the real fr/de/es descriptions afterwards (asked in
// the tracking issue and in CLAUDE.md).
// -----------------------------------------------------------------------------

import { defaultRepoName } from '../names.js';
import { inLang } from '../i18n.js';

/** "A long sentence…" cut at a word boundary to fit `max` characters. */
export function shorten(text, max = 100) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 40 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`;
}

// The store refuses a manifest name of more than 30 characters.
export const NAME_MAX = 30;

/**
 * Name for Gladys (30 characters at most): "Navitia (réseaux de transport
 * français)" -> "Navitia"; otherwise cut at a word boundary.
 */
export function storeName(name) {
  const clean = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= NAME_MAX) return clean;
  const short = clean.replace(/\s*[(\[][^)\]]*[)\]]\s*/g, ' ').replace(/\s+[-–—:\/|]\s+.*$/, '').trim();
  if (short.length >= 2 && short.length <= NAME_MAX) return short;
  const cut = clean.slice(0, NAME_MAX + 1);
  const space = cut.lastIndexOf(' ');
  return (space >= 2 ? cut.slice(0, space) : clean.slice(0, NAME_MAX)).replace(/[\s,;:.(-]+$/, '');
}

/** Generic but valid store descriptions (10 to 100 characters). */
export function genericDescriptions(name) {
  const n = shorten(name, 60);
  return {
    fr: `Intégration ${n} pour Gladys Assistant.`,
    en: `${n} integration for Gladys Assistant.`,
    de: `${n}-Integration für Gladys Assistant.`,
    es: `Integración de ${n} para Gladys Assistant.`,
  };
}

/**
 * Specification of a launch from the tracker: written in the tracking issue and
 * in CLAUDE.md, so in the language of the texts published on GitHub (`lang`).
 * The Home Assistant line is read back by the forum messages (haDoc() in texts.js).
 */
export function autoSpec(idea, lang = 'fr') {
  const lines = [
    inLang(lang, "Reproduire dans Gladys l'intégration Home Assistant « {name} ».", { name: idea.name }),
    idea.description ? inLang(lang, "Ce qu'elle fait : {description}", { description: idea.description }) : null,
    idea.docUrl ? inLang(lang, 'Documentation Home Assistant : {url}', { url: idea.docUrl }) : null,
    idea.access ? inLang(lang, 'Accès : {access}.', { access: idea.access }) : null,
    '',
    inLang(lang, 'Commencer par les fonctions principales, en local quand c’est possible, avec des tests.'),
    inLang(lang, 'Rédiger aussi de vraies descriptions fr, de et es dans le manifeste (10 à 100 caractères) : celles du lancement sont génériques.'),
  ];
  return lines.filter((l) => l !== null).join('\n');
}

/** Launch request built from a tracker idea (same shape as the form). */
export function autofillFromIdea(idea, lang = 'fr') {
  const generic = genericDescriptions(idea.name);
  const en = shorten(idea.description, 100);
  return {
    ideaKey: idea.key,
    displayName: storeName(idea.name),
    repoName: defaultRepoName(idea.name),
    description: { ...generic, ...(en.length >= 10 ? { en } : {}) },
    categories: idea.categories?.length ? idea.categories : ['services'],
    keywords: [],
    spec: autoSpec(idea, lang),
    autoFilled: true,
  };
}
