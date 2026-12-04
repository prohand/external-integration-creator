// Texts written on GitHub (README, CLAUDE.md, issues, pull requests, commits,
// messages to Claude) when Réglages → « Langue des textes publiés sur GitHub » is
// English: inLang() in src/. Not used to translate what is shown in the app.
// The long Markdown blocks (CLAUDE.md « Objective », tracking issue body, rules and
// request to Claude) have their English template next to the French one in
// src/launch/texts.js.
export default {
  // --- tracking issue (src/launch/texts.js: issueBody; the rest of the check-list is ISSUE_CHECKLIST_EN) ---
  'Descriptions fr, de et es rédigées dans le manifeste (10 à 100 caractères)':
    'fr, de and es descriptions written in the manifest (10 to 100 characters)',

  // --- specification of a one-click launch (src/launch/autofill.js: autoSpec) ---
  // « Home Assistant documentation: » is read back by the forum messages (haDoc() in texts.js).
  "Reproduire dans Gladys l'intégration Home Assistant « {name} ».": 'Bring the Home Assistant integration "{name}" to Gladys.',
  "Ce qu'elle fait : {description}": 'What it does: {description}',
  'Documentation Home Assistant : {url}': 'Home Assistant documentation: {url}',
  'Accès : {access}.': 'Access: {access}.',
  'Commencer par les fonctions principales, en local quand c’est possible, avec des tests.':
    'Start with the main features, locally when possible, with tests.',
  'Rédiger aussi de vraies descriptions fr, de et es dans le manifeste (10 à 100 caractères) : celles du lancement sont génériques.':
    'Also write real fr, de and es descriptions in the manifest (10 to 100 characters): the ones from the launch are generic.',

  // --- label descriptions of config/repo-settings.json (src/launch/steps.js: names unchanged) ---
  'Travail confié à Claude': 'Work assigned to Claude',
  'Développement en cours': 'Development in progress',
  'Prêt pour le store Gladys': 'Ready for the Gladys store',

  // --- commit of Réglages → « Appliquer aux dépôts déjà lancés » (src/app/publish.js) ---
  'chore(claude): {n} tour': 'chore(claude): {n} turn',
  'chore(claude): {n} tours': 'chore(claude): {n} turns',
  ', modèle {model}': ', model {model}',
};
