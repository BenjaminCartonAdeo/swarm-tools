---
description: A worker ended its turn while a long command was still running (D7).
---

# long-command-timeout

## Symptom

Un worker a rendu la main au milieu d'un build (Maven 2 min 30 contre un timeout shell de
120 s), ou son résultat arrive alors qu'un processus tourne encore. Le travail est
partiel et le verdict de review portera sur un état intermédiaire.

## Check

`swarm_mission_status` : la cellule est `running` sans soumission, ou son unité est
`BOUND`. Lis le reçu de review (`swarm_review`) : les tests annoncés ne couvrent pas ce
que la commande devait produire.

## Action

Relance la cellule avec `swarm_spawn_retry`. Le prompt rendu impose désormais un timeout au
moins égal à la durée attendue (600 000 ms pour un build JVM) et interdit de terminer le
tour pendant qu'une commande s'exécute. Ne réutilise pas le prompt tronqué.

## Verify

La nouvelle soumission contient la sortie complète de la commande, tests compris, et
`swarm_review` peut lire un diff final. Aucun processus orphelin ne subsiste.
