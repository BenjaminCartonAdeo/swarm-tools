---
"swarm-mail": patch
---

## Le clientmort ne revient plus hanter les caches

Un appelant pouvait fermer l'adaptateur libSQL partagé directement, sans passer
par le chemin qui vide les caches. Les outils suivants recevaient alors un client
mort et levaient `CLIENT_CLOSED` — ce qui faisait échouer une vingtaine de tests
du plugin, et pouvait casser une session réelle après un nettoyage mal placé.

**Ce qui change :**

- `DatabaseAdapter` expose une option `isClosed()` : un drapeau local, sans
  requête, posé par `LibSQLAdapter.close()` (idempotent).
- `getOrCreateAdapter`, `getSwarmMailLibSQL` et `getHiveAdapter` détectent une
  entrée fermée, la retirent du cache et en reconstruisent une saine.
- `closeAllSwarmMailLibSQL` vide désormais aussi le cache partagé des adaptateurs.
- Les caches de mémoire et de hivemind du plugin font la même vérification.

**Compatibilité :** `isClosed` est optionnelle ; un adaptateur tiers qui ne
l'implémente pas garde le comportement précédent.

> « Le mieux est l'ennemi du bien. »
> — Voltaire, *Dictionnaire philosophique* (1764)
