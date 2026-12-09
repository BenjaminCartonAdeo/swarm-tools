---
description: A dispatch is refused with dependency_not_done; unblock or waive it.
---

# dependency-failed

## Symptom

Un dispatch est refusé avec `dependency_not_done`, ou une cellule apparaît en
`blocked_by` alors qu'elle n'a pas encore d'unité. La dépendance amont n'a pas atteint
`DONE`.

## Check

`swarm_mission_status` : la cellule liste `blocked_by: [<id>]`. Regarde l'unité de la
dépendance : `needs_changes` requiert un retry, `finalizing` requiert une réconciliation,
un waiver déjà posé apparaît avec sa raison.

## Action

Répare la dépendance d'abord (`swarm_spawn_retry` ou `swarm_reconcile` selon son état). Si
la dépendance est réellement hors périmètre, `swarm_waive_dependency({cell_id,
dependency_id, reason})` — coordonnateur seulement, motif obligatoire, réversible. Le
gate reste la seule voie : pas de dispatch direct.

## Verify

`swarm_mission_status` ne montre plus la dépendance en `blocked_by`, le dispatch de la
cellule passe, et le journal du waiver (ou son absence) est cohérent avec la raison posée.
