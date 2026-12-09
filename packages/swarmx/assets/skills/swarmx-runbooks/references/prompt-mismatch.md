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

En mode verbatim (défaut), dispatche le `prompt` stocké tel quel, éventuellement suivi de
`## Coordinator addendum` et de texte libre. En mode référence, dispatche le marqueur de
cellule seul et laisse le gate l'étendre. Ne recolle jamais une version partielle.

## Verify

`subagent` accepte le dispatch : plus de `prompt_mismatch`. Le prompt reçu par le worker
contient le marqueur, le protocole et le bloc `[acceptance]` complet.
