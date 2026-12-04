// -----------------------------------------------------------------------------
// Models of specification (« Cahier des charges ») for the launch form: a frame
// to fill in, by kind of integration. The text between « … » is to replace.
// -----------------------------------------------------------------------------

import { t } from '../i18n.js';

const COMMON =
  '\n\n' + t('Pour toutes les fonctions :') + '\n' +
  '- ' + t('Réglages : ce que la personne saisit dans Gladys (…), avec un bouton pour tester la connexion.') + '\n' +
  '- ' + t('Erreurs : un message clair quand le service ou l’appareil ne répond pas, sans arrêter l’intégration.') + '\n' +
  '- ' + t('Documentation : comment obtenir les identifiants et ce que l’intégration fait, en fr, en, de et es.');

export const SPEC_TEMPLATES = [
  {
    key: 'cloud',
    label: t('Service en ligne (API cloud)'),
    text:
      t('Intégration du service en ligne « … » (documentation de l’API : https://…).') + '\n\n' +
      t('Connexion : clé d’API ou compte « … » (OAuth2 si l’API le demande).') + '\n\n' +
      t('Appareils et données à créer dans Gladys :') + '\n' +
      '- ' + t('« … » : valeur « … » (unité « … »), lue toutes les … minutes ;') + '\n' +
      '- ' + t('« … » : commande « … » (allumer, éteindre, régler…).') + '\n\n' +
      t('Limites de l’API : … appels par heure ; ne jamais les dépasser (intervalle de lecture réglable).') + '\n' +
      t('Transport : cloud. Pays : « … ».') +
      COMMON,
  },
  {
    key: 'local',
    label: t('Appareil sur le réseau local (HTTP, TCP)'),
    text:
      t('Intégration des appareils « … » de la marque « … », joints sur le réseau local (documentation : https://…).') + '\n\n' +
      t('Découverte : recherche automatique sur le réseau (mDNS, SSDP ou « … ») ; sinon, saisie de l’adresse IP.') + '\n' +
      t('Connexion : HTTP sur le port « … » (mot de passe ou jeton local si l’appareil en demande).') + '\n\n' +
      t('Pour chaque appareil trouvé :') + '\n' +
      '- ' + t('état « … » (allumé, éteint, valeur, unité « … ») ;') + '\n' +
      '- ' + t('commande « … ».') + '\n\n' +
      t('Mise à jour : lecture toutes les … secondes, ou messages poussés par l’appareil s’il le permet.') + '\n' +
      t('Transport : local. Aucun service en ligne n’est appelé.') +
      COMMON,
  },
  {
    key: 'mqtt',
    label: t('Appareil ou passerelle MQTT'),
    text:
      t('Intégration des appareils « … » qui publient en MQTT (documentation des sujets : https://…).') + '\n\n' +
      t('Broker : celui de Gladys par défaut ; adresse, utilisateur et mot de passe réglables.') + '\n' +
      t('Sujets écoutés : « …/+/state » ; sujets de commande : « …/+/set ».') + '\n\n' +
      t('Découverte : un appareil est proposé dès son premier message.') + '\n' +
      t('Pour chaque appareil :') + '\n' +
      '- ' + t('valeurs lues dans le message (JSON) : « … » (unité « … ») ;') + '\n' +
      '- ' + t('commandes : « … ».') + '\n\n' +
      t('Transport : local.') +
      COMMON,
  },
  {
    key: 'webhook',
    label: t('Service qui appelle Gladys (webhook)'),
    text:
      t('Intégration du service « … », qui envoie ses événements à une adresse (webhook) (documentation : https://…).') + '\n\n' +
      t('Réception : l’intégration expose une adresse à coller dans le service ; chaque appel est vérifié (signature ou jeton secret).') + '\n\n' +
      t('Événements reçus et ce qu’ils changent dans Gladys :') + '\n' +
      '- ' + t('« … » : met à jour « … » ;') + '\n' +
      '- ' + t('« … » : déclenche une scène (déclencheur « … »).') + '\n\n' +
      t('Transport : cloud (le service doit pouvoir joindre Gladys).') +
      COMMON,
  },
  {
    key: 'calendar',
    label: t('Calendrier ou données planifiées'),
    text:
      t('Intégration du calendrier « … » (format iCal / CalDAV / API « … », documentation : https://…).') + '\n\n' +
      t('Connexion : adresse du calendrier, ou compte « … ».') + '\n' +
      t('Synchronisation : toutes les … minutes ; les événements des … prochains jours.') + '\n\n' +
      t('Dans Gladys : les événements apparaissent dans le calendrier, avec titre, début, fin et lieu.') + '\n' +
      t('Déclencheurs de scène : « début d’un événement », « … minutes avant ».') +
      COMMON,
  },
];
