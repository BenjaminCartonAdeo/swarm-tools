---
"opencode-swarm-plugin": patch
---

## 🐝 The Retry Prompt Stops Guessing the Budget

`swarm_spawn_retry` used to print `RETRY ATTEMPT n/3` no matter what the mission
budget said. A cell allowed two iterations still read "of 3" in the prompt that
was handed to the next worker — a number copied from a template instead of the
ledger.

**What changed:**
- New optional `max_attempts` argument; the denominator of the retry line, the
  `swarmmail_init` task description and the closing reminder all read it.
- Default stays 3 when the coordinator omits it, so existing callers are
  unchanged.

**Why it matters:** the worker can tell whether a failure is final from the
prompt itself, instead of trusting a constant that contradicts the budget.

> "Everything should be made as simple as possible, but not simpler."
> — attributed to Albert Einstein (1974, *The Journal of the American Medical Association*)

Backward compatible: callers that never pass `max_attempts` still see `n/3`.
