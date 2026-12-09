---
description: Close an unrecoverable mission and leave the hive clean.
---

# abandon-cleanup

## Symptom

La mission ne peut plus avancer (plafond épuisé, dépendance irréparable, travail
abandonné) et reste `OPEN` : les gates de dispatch continuent de s'appliquer et les
réservations traînent.

## Check

`swarm_mission_status` pour l'état des cellules et des unités, `hive_cells` pour les
cellules encore ouvertes et bloquées, `swarmmail_inbox` pour les messages non lus. Note ce
qui n'a pas été mesuré au lieu de l'estimer.

## Action

`swarm_finish({reason, abandon: true})` pour clôturer sans prétendre au succès.
`swarm_reset` est destructif : réservé au cas où aucune donnée ne mérite d'être gardée.
Puis `swarmmail_release_all` pour libérer les réservations et `hive_sync` pour propager.

## Verify

La mission est close ou abandonnée, plus aucun dispatch n'est gaté, les réservations sont
libérées et les cellules restantes sont closes ou bloquées avec un motif. Le prochain
démarrage part d'une ardoise propre.
