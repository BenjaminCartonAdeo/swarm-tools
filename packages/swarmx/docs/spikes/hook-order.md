# Spike: tool hook order between plugins (swarmx dispatch token × model router)

Swarmx's dispatch gate mutates the tool input in `tool.execute.before`
(`attachDispatchToken` in `src/dispatch.ts`). The host's plugin API exposes it as
`event.input` (mutable `unknown`; `@opencode/plugin@2.3.0`), not
`output.args` as the plan text said. This spike measures whether a plugin
loaded *later* sees that mutation.

## Method

- Host: `opencode v2.4.6` (`SWARMX_OPENCODE_BIN`), started as `opencode serve`
  in a fresh temporary Git project with isolated `HOME`/`XDG_*` directories and
  its own generated `opencode.json` for each run.
- Fixtures: `tests/fixtures/order-mutator-plugin.ts` appends
  `<!-- mutated -->` to `event.input.prompt`; `tests/fixtures/order-observer-plugin.ts`
  records the prompt it is handed to `$SWARMX_PROBE_LOG`. Both are loaded as
  plugin packages listed in the `plugins` array in the order under test.
- The fake model answers the first turn with a `subagent` tool call; both
  plugins' `execute.before` hooks fire on that call.
- Test: `hookOrderObserverSeesMutatedPrompt` in
  `tests/real-host.integration.test.ts` (skips when no host binary).

## Observations

| Plugin order | Observer saw mutated prompt |
| --- | --- |
| `[order-mutator, order-observer]` | **yes** — `mutated: true`, prompt ended with `<!-- mutated -->` |
| `[order-observer, order-mutator]` | **no** — `mutated: false`, prompt unchanged |

Conclusion of the measurement: the host passes the *same* mutable input object
through both hooks, so a later-loaded plugin sees an earlier plugin's mutation
of `event.input.prompt` (in-place mutation, order-dependent).

## The user's real plugin order

Read from the two configs:

- `~/.config/opencode/opencode.json`: `"plugins": ["opencode-model-router"]`
- `/home/benjamin/Dev/.opencode/opencode.json`: `"plugins": ["superpowers@git+https://github.com/obra/superpowers.git"]`

Neither array lists swarmx, and the two arrays never contain both swarmx and
the router. The only swarmx registration on this machine is
`/home/benjamin/Dev/.opencode/plugins.v1/swarm-dispatch.ts`, outside the V2
`plugins` arrays (the `plugins.v1` directory is not the host's plugin
discovery path).

So "swarmx runs before `opencode-model-router`" is **not** the user's real
order: as configured, the router cannot inherit a swarmx gate mutation because
the swarmx gate is not loaded alongside it. The visible-order measurement above
does not change that.

router-sees-gate-prompt: no
