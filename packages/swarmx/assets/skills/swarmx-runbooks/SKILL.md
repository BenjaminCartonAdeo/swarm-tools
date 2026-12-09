---
name: swarmx-runbooks
description: Incident runbooks for a swarmx mission. Load when a mission stalls, a gate refuses a dispatch, a worker times out, a review loops or a dependency blocks — one reference per symptom, each with the tool to check and the action to take.
---

# swarmx — runbooks

Chaque référence suit le même contrat : **Symptom** (ce que tu observes), **Check**
(l'outil qui prouve l'état), **Action** (la réparation, un seul chemin), **Verify**
(comment tu sais que c'est fini). Applique une référence à la fois, puis vérifie.

| Référence | Symptôme |
|---|---|
| `stuck-publishing` | une unité reste `PUBLISHING` ou `RETURNING` |
| `long-command-timeout` | un tour worker se termine pendant une commande |
| `needs-changes-loop` | des reviews `needs_changes` se répètent |
| `dependency-failed` | un dispatch refuse `dependency_not_done` |
| `prompt-mismatch` | un dispatch refuse `prompt_mismatch` |
| `dispatch-inputs-lost` | le router signale des entrées perdues |
| `abandon-cleanup` | la mission est irrécupérable, il faut repartir propre |
| `start-modes` | le brouillon ne se crée pas ou le mode est faux |

Un refus de gate n'est jamais contourné : la sortie de secours est l'action listée,
jamais un autre agent, une autre session ou un waiver sans motif.
