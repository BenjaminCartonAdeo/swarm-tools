# Router: "dispatch inputs were lost" after plugin reloads

Issue draft for the `opencode-model-router` maintainers. Reported against the
router as observed during a long coordinator session; this document records the
symptom and the code location that appears to explain it. It does not claim a
fix.

## Observed

During a long swarmx coordinator session, the router aborted verification with
the message "dispatch inputs were lost". The failure appeared after the host
plugin was reloaded mid-session: two reloads were recorded at **16:55:28** and
**16:57:58**. Before the reloads the same dispatch/verify cycle had run without
this error. After a reload, the router no longer had the arguments it had
captured for the in-flight call, so verification failed instead of judging the
result.

The practical effect: a child task that had already been dispatched could not
be verified, and the coordinator was forced to re-dispatch work it had already
sent.

## Evidence

- Session: `ses_dc3a9dfabffevlw0Zwe9FlDn45`.
- Plugin reloads observed in that session at 16:55:28 and 16:57:58; the
  "dispatch inputs were lost" error appears after them.
- The router captures the dispatch arguments in an in-memory map,
  `taskArgsByCall`:
  - `src/index.ts:4249-4254` — the map is populated when a dispatch tool call is
    intercepted.
  - `src/index.ts:4800-4806` — the map is read back during verification.
- Installed router package inspected at
  `~/.cache/opencode/npm/opencode-model-router@latest/`.

The two line ranges above are the ones recorded during triage; they were not
re-read from the installed package while writing this draft.

## Expected

Captured dispatch inputs should survive a plugin reload, or verification should
be able to recover them from the tool call it is verifying. An in-memory map
whose lifetime is shorter than the call it describes makes verification depend
on process continuity, which a reload breaks.

## Suggested fix

Two options, either of which removes the dependency on in-memory state across a
reload:

1. Persist the captured arguments in the host-side store, keyed by the call id,
   so they can be read after a reload; or
2. On verification, re-read the arguments from the tool inputs of the call being
   verified instead of relying on the earlier capture.

Neither option has been implemented or verified by the reporter.

## Repro

1. Start a coordinator session that dispatches a child task through the router.
2. Before the child result is verified, reload the host plugin (or otherwise
   restart the plugin process) so the router's in-memory state is dropped.
3. Let the child task finish and attempt verification.
4. Observe "dispatch inputs were lost" instead of a verdict.

Related session: `ses_dc3a9dfabffevlw0Zwe9FlDn45` (reloads at 16:55:28 and
16:57:58).
