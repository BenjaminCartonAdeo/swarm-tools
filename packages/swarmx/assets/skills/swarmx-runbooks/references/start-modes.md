---
description: Pick the right start flags; understand why a draft did not create.
---

# start-modes

## Symptom

`swarm_start_mission` ne crée rien : il rend `invalid`, `needs_confirmation`,
`needs_decisions` ou `stale_draft`. Ou la mission part en mode `audit` alors qu'elle doit
écrire du code.

## Check

La réponse de `swarm_start_mission` : `violations` (cellules fautives, budget dépassé,
fichier manquant), `warnings` et `next_actions`. Le mode se déduit du travail attendu :
`audit` ne produit pas de diff, `dev` en produit.

## Action

Corrige le brouillon puis rejoue `swarm_start_mission` sans `confirm`. Budget insuffisant :
augmente `--max-spawns` ou pose `--accept-risk`. Décision d'agent manquante : tranche avec
`--auto` n'arbitre pas, le brouillon reste `needs_decisions`. `needs_confirmation` et
`needs_decisions` affichent le tableau des cellules (sous-agent, dépendances, fichiers) et
les vagues : présente-le tel quel puis attends un accord explicite (`go` / `ok`) avant de
confirmer avec le hash courant ; un hash périmé se redemande.

## Verify

La réponse est `created` : un épic et les cellules existent, et chaque cellule prête a une
action `subagent` dans `next_actions`. Le brouillon a été supprimé.
