// -----------------------------------------------------------------------------
// Models of specification (« Cahier des charges ») for the launch form: a frame
// to fill in, by kind of integration. The text between « … » is to replace.
// -----------------------------------------------------------------------------

const COMMON =
  '\n\nPour toutes les fonctions :\n' +
  '- Réglages : ce que la personne saisit dans Gladys (…), avec un bouton pour tester la connexion.\n' +
  '- Erreurs : un message clair quand le service ou l’appareil ne répond pas, sans arrêter l’intégration.\n' +
  '- Documentation : comment obtenir les identifiants et ce que l’intégration fait, en fr, en, de et es.';

export const SPEC_TEMPLATES = [
  {
    key: 'cloud',
    label: 'Service en ligne (API cloud)',
    text:
      'Intégration du service en ligne « … » (documentation de l’API : https://…).\n\n' +
      'Connexion : clé d’API ou compte « … » (OAuth2 si l’API le demande).\n\n' +
      'Appareils et données à créer dans Gladys :\n' +
      '- « … » : valeur « … » (unité « … »), lue toutes les … minutes ;\n' +
      '- « … » : commande « … » (allumer, éteindre, régler…).\n\n' +
      'Limites de l’API : … appels par heure ; ne jamais les dépasser (intervalle de lecture réglable).\n' +
      'Transport : cloud. Pays : « … ».' +
      COMMON,
  },
  {
    key: 'local',
    label: 'Appareil sur le réseau local (HTTP, TCP)',
    text:
      'Intégration des appareils « … » de la marque « … », joints sur le réseau local (documentation : https://…).\n\n' +
      'Découverte : recherche automatique sur le réseau (mDNS, SSDP ou « … ») ; sinon, saisie de l’adresse IP.\n' +
      'Connexion : HTTP sur le port « … » (mot de passe ou jeton local si l’appareil en demande).\n\n' +
      'Pour chaque appareil trouvé :\n' +
      '- état « … » (allumé, éteint, valeur, unité « … ») ;\n' +
      '- commande « … ».\n\n' +
      'Mise à jour : lecture toutes les … secondes, ou messages poussés par l’appareil s’il le permet.\n' +
      'Transport : local. Aucun service en ligne n’est appelé.' +
      COMMON,
  },
  {
    key: 'mqtt',
    label: 'Appareil ou passerelle MQTT',
    text:
      'Intégration des appareils « … » qui publient en MQTT (documentation des sujets : https://…).\n\n' +
      'Broker : celui de Gladys par défaut ; adresse, utilisateur et mot de passe réglables.\n' +
      'Sujets écoutés : « …/+/state » ; sujets de commande : « …/+/set ».\n\n' +
      'Découverte : un appareil est proposé dès son premier message.\n' +
      'Pour chaque appareil :\n' +
      '- valeurs lues dans le message (JSON) : « … » (unité « … ») ;\n' +
      '- commandes : « … ».\n\n' +
      'Transport : local.' +
      COMMON,
  },
  {
    key: 'webhook',
    label: 'Service qui appelle Gladys (webhook)',
    text:
      'Intégration du service « … », qui envoie ses événements à une adresse (webhook) (documentation : https://…).\n\n' +
      'Réception : l’intégration expose une adresse à coller dans le service ; chaque appel est vérifié (signature ou jeton secret).\n\n' +
      'Événements reçus et ce qu’ils changent dans Gladys :\n' +
      '- « … » : met à jour « … » ;\n' +
      '- « … » : déclenche une scène (déclencheur « … »).\n\n' +
      'Transport : cloud (le service doit pouvoir joindre Gladys).' +
      COMMON,
  },
  {
    key: 'calendar',
    label: 'Calendrier ou données planifiées',
    text:
      'Intégration du calendrier « … » (format iCal / CalDAV / API « … », documentation : https://…).\n\n' +
      'Connexion : adresse du calendrier, ou compte « … ».\n' +
      'Synchronisation : toutes les … minutes ; les événements des … prochains jours.\n\n' +
      'Dans Gladys : les événements apparaissent dans le calendrier, avec titre, début, fin et lieu.\n' +
      'Déclencheurs de scène : « début d’un événement », « … minutes avant ».' +
      COMMON,
  },
];
