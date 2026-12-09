---
description: The router reports lost dispatch inputs after a plugin reload (D6).
---

# dispatch-inputs-lost

## Symptom

Le routeur de modèles signale « dispatch inputs were lost » après un rechargement de
plugin (reproduit deux fois en session). Le dispatch a été émis mais l'entrée n'existe
plus côté routeur : le worker peut ne jamais recevoir sa tâche.

## Check

`swarm_mission_status` : l'unité de la cellule n'existe pas ou reste `RESERVED` sans
soumission, et aucun enfant ne tourne. Le journal de session montre le rechargement entre
l'émission et la perte.

## Action

Redispatche la même cellule depuis son action `next_actions` : le dispatch est idempotent
(le gate retrouve la même affectation et le même prompt stocké). Ne compte pas sur un état
en mémoire du routeur ; après un rechargement, la source de vérité est le ledger.

## Verify

`swarm_mission_status` montre une seule unité pour la cellule, en `BOUND` puis soumise.
Aucun doublon de cellule ni double décrément de budget.
