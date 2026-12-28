# Acceptation DSP 204 : USB vers navigateur LAN

Ce parcours qualifie uniquement la consultation du DSP 204 par un second navigateur. Il ne change
ni réglage audio, ni preset, ni EEPROM, ni firmware. Le microphone et la lecture audio ne sont pas
utilisés.

## Conditions préalables

- réseau privé de confiance et adresse IPv4 exacte de l’ordinateur-pont ;
- DSP 204 relié par USB, application officielle fermée ;
- source audio débranchée ou muette par précaution ;
- interface web compilée et dépendance optionnelle `node-hid` disponible ;
- certificat et clé destinés à l’adresse exacte, certificat approuvé par le second navigateur ;
- deux secrets forts, différents, fournis par `DSP_STUDIO_PIN` et
  `DSP_STUDIO_OPERATOR_PIN`, jamais sur la ligne de commande ;
- port choisi libre. Aucun changement de pare-feu, routeur ou VLAN ne fait partie de ce parcours.

Si le DSP n’est pas déjà mémorisé, le préparer d’abord sur `127.0.0.1` dans un dossier de données
isolé, l’ajouter par USB, puis arrêter le pont. Cette étape ne pilote pas le DSP. La session LAN est
ensuite toujours relancée avec `--read-only`.

## Démarrage sûr

1. Vérifier qu’aucun processus n’écoute le port choisi.
2. Démarrer avec une adresse précise, TLS, le dossier isolé et la protection globale :

   `npm start -- --host <adresse-du-pont> --port <port> --cert <certificat> --key <clé> --data <dossier-isolé> --read-only`

3. Exiger le message `prêt` et l’URL HTTPS exacte. Si le port est occupé, le processus doit annoncer
   **pont non démarré**, sortir en erreur et ne jamais remplacer le service existant.
4. Vérifier `/api/health` : `ok`, version, `readOnly: true`; aucun appareil, chemin USB ou secret ne
   doit apparaître dans cette réponse publique.

## Second navigateur

Depuis un téléphone ou un autre ordinateur du même réseau :

1. ouvrir l’URL HTTPS exacte et vérifier le certificat avant de continuer ;
2. sans code, confirmer le rôle lecteur et l’absence de chemin USB, mémoire système brute et mots de
   passe ; l’identifiant navigateur doit être opaque et stable, jamais dérivé du chemin USB ;
3. entrer le code administrateur seulement en mémoire vive, connecter le DSP mémorisé et confirmer
   `DSP 204 V0104P` ainsi que le bandeau **Lecture seule** ;
4. relever le preset actif, les emplacements occupés, les noms, les 15 pages bornées, l’état de
   verrouillage, les deux vumètres d’entrée et les quatre vumètres de sortie ;
5. mettre le téléphone en veille puis le rouvrir et vérifier la reconnexion ;
6. essayer une modification visible, un rappel de preset, un téléchargement complet et une
   opération de bibliothèque : toutes doivent être refusées avant le transport ;
7. arrêter le pont et confirmer que le navigateur indique qu’il est injoignable au lieu de conserver
   un faux état en ligne.

## Preuves et restauration

Conserver la révision, l’empreinte du paquet, l’heure, les adresses non sensibles, le résultat de
chaque étape et un audit des trames. Après l’initialisation, aucune trame de réglage, rappel, stockage,
EEPROM, reset ou test sonore ne doit être observée. Fermer le pont, supprimer le dossier isolé si sa
conservation n’est pas utile, et laisser le DSP déverrouillé avec ses réglages initiaux inchangés.

Un échec de certificat, d’authentification, de reconnexion, de redaction ou l’apparition d’une trame
interdite arrête immédiatement la qualification. Il ne doit jamais être contourné en ouvrant une
écoute HTTP ou générique.
