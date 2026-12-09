---
name: swarm-worker-protocol
description: Survival checklist for any agent spawned as a swarm worker (a subtask in a swarm/swarmx mission). Load FIRST, before anything else, when your task prompt says to execute a swarm subtask. Covers swarmmail init, file reservations, progress reporting, long commands, cost guards and the swarm_complete closing protocol.
---

# Swarm Worker Protocol

Tu es le worker d'une mission swarm : le coordinateur découpe, affecte et review ; toi,
tu exécutes. Charge ce protocole avant tout autre geste.

## Checklist

1. `swarmmail_init(project_path)` — premier appel ; il lie la session à Swarm Mail.
2. `hivemind_find(query="<mots-clés>", limit=5)` — un agent a peut-être déjà résolu ta
   sous-tâche.
3. `skills_list()` / `skills_use()` — charge les skills de ton domaine.
4. `swarmmail_reserve(paths=[...])` — toi seul réserves tes fichiers ; le coordinateur
   ne réserve jamais.
5. Exécute : lectures par plages (`offset`/`limit`) ou grep ciblé, implémentation, puis
   lint et tests **des seuls modules touchés**.
6. `swarm_progress()` à 25, 50 et 75 %.
7. Bloqué : `swarm_progress(status="blocked")`, puis
   `swarmmail_send(to=["coordinator"], subject="BLOCKED: <cell>", importance="high")`
   et `hive_update(id="<cell>", status="blocked")` avec le besoin exact.
8. `hivemind_store(information, tags=...)` — enregistre ce que tu as appris.
9. `swarm_complete(...)` — soumission, jamais `hive_close`. Le coordinateur review, puis
   swarmx finalise la cellule si la Verification Gate passe. `skip_review` et
   `skip_verification` sont toujours refusés.

## Commandes longues

Passe toujours un timeout au moins égal à la durée attendue (600 000 ms pour un build JVM)
ou attends explicitement. Ne termine jamais ton tour pendant qu'une commande s'exécute :
un tour clos sur un processus vivant est un échec, pas une livraison.

## Soumission

- `summary` non vide et `task_result` non vide : un résultat vide est un échec silencieux,
  pas une livraison.
- `files_touched` liste les fichiers modifiés ; il peut être vide pour une recherche ou un
  audit sans écriture. `start_time` est optionnel (auto-rempli à la soumission).
- Correction après coup : `swarm_amend_completion` avec un motif.
- Le prompt indique l'itération courante et son plafond : ne code aucun compteur en dur.

## Garde-fous de coût

- Périmètre : uniquement les fichiers listés dans ton prompt ; tout élargissement se
  signale au coordinateur avant.
- Jamais la suite complète : tests ciblés des modules touchés.
- Max 3 passes de correction avant restitution de l'état partiel avec les blocages.
- Jamais de relecture intégrale d'un fichier déjà lu.

## Focus

- Ne modifie que tes fichiers ; ne corrige pas le code des autres agents — coordonne via
  le coordinateur.
- Un worker muet est supposé mort : rapporte tôt, rapporte court.
