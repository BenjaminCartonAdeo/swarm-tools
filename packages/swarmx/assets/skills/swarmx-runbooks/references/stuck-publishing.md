---
description: Recover a unit stuck in PUBLISHING or RETURNING (D1, SPOM-5988).
---

# stuck-publishing

## Symptom

Une cellule a été approuvée mais l'unité reste `PUBLISHING` (ou `RETURNING`), son effet
`backend_complete` est `unknown`, et la mission reste `OPEN` alors que le travail est fait.

## Check

`swarm_mission_status` : `derived_status` vaut `finalizing` et l'effet porte une erreur
`project_key` / `cell_id`. Le rejeu est sûr : l'effet est idempotent et ne réécrit pas la
cellule une fois close.

## Action

`swarm_reconcile({cell_id})`. Si l'effet est `failed_mandatory` parce que la cellule est
introuvable sous la clé, vérifie le chemin du dépôt (la clé Hive est le chemin, jamais
l'identifiant de projet OpenCode) puis relance `swarm_reconcile`. Un effet au plafond de
tentatives (`needs_human`) ne se répare pas en boucle : escalade.

## Verify

`swarm_mission_status` montre l'unité `DONE` (ou `CHANGES_REQUESTED` pour `RETURNING`),
l'effet `succeeded` et la cellule close. La mission peut passer à la cellule suivante.
