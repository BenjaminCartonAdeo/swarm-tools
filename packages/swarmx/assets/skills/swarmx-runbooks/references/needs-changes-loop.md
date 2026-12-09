---
description: Break a loop of repeated needs_changes reviews without wasting spawns.
---

# needs-changes-loop

## Symptom

La même cellule revient en `needs_changes` à chaque review. L'unité est
`CHANGES_REQUESTED` et le budget de spawns se consomme sans progrès mesurable.

## Check

`swarm_mission_status` : lis `attempt`, le budget restant et les issues de la dernière
review. Compare-les aux précédentes : mêmes issues = même classe de correctif, pas une
nouvelle tentative.

## Action

`swarm_spawn_retry({cell_id})` seulement si tu changes de classe de correctif (test
manquant, conception, périmètre). Au plafond d'itérations, ne respawn pas : parke la
cellule `blocked` avec un motif et escalade. Un refus « plafond atteint » ne se contourne
pas par une session neuve.

## Verify

La review suivante approuve, ou la cellule est `blocked` avec un motif lisible et une
escalade humaine explicite. Le budget n'a plus bougé sans résultat.
