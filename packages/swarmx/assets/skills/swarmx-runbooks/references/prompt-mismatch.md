---
description: A dispatch is refused with prompt_mismatch; rebuild the prompt (D3).
---

# prompt-mismatch

## Symptom

Le gate refuse le dispatch avec `prompt_mismatch`, avec l'offset de la première
divergence et la longueur attendue. Typiquement, un prompt tronqué ou un placeholder a
été recopié à la place du prompt généré.

## Check

`swarm_mission_status` puis l'action `next_actions` de la cellule : elle porte le
`prompt` stocké (`rendered_prompt`), gelé à la création. Compare-le à ce que tu allais
dispatcher : le marqueur de cellule doit apparaître exactement une fois.

## Action

Dispatche le `prompt` stocké tel quel, éventuellement suivi de `## Coordinator
addendum` et de texte libre. Le marqueur de cellule seul est aussi accepté — le gate
l'étend avec le `rendered_prompt` stocké, sans variable d'environnement. Ne recolle
jamais une version partielle.

## Verify

`subagent` accepte le dispatch : plus de `prompt_mismatch`. Le prompt reçu par le worker
contient le marqueur, le protocole et le bloc `[acceptance]` complet.
