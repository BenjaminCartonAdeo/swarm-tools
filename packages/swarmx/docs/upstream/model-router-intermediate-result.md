# Router: verifier judged an intermediate `running` child result

Issue draft for the `opencode-model-router` maintainers. This documents a case
where the verifier treated a child result that was still `running` as if it were
final. It describes the observation only and does not assert a fix.

## Observed

A coordinator dispatched a child task that launched a long-running command
(a Maven build lasting roughly 2 min 30 s, longer than the 120 s shell timeout).
While that command was still executing, the child reported its status as
`running`. The router's verifier then judged that `running` result rather than
waiting for the child to finish: it produced a verdict on incomplete output.
Because the child had not reached a terminal state, the verdict was formed on a
partial result — tool output that was still being produced and a status that
explicitly said the work was ongoing.

## Evidence

- The child result carried status `running` at the moment verification ran; a
  `running` status by definition means the child has not finished.
- The underlying command was a long build (Maven, ~2 min 30 s) that exceeds the
  120 s shell timeout used for tool calls, so the child's turn necessarily
  spanned more than one tool call and reported progress between them.
- Design evidence row D4 of the refonte-b design records this class of failure:
  "Router judged an intermediate `running` child result".

No log excerpt or line reference for the verifier path is included here; the
observation rests on the session record and the `running` status of the judged
result.

## Expected

A result whose status is `running` is a progress report, not a verdict input.
Verification should only judge a child result that has reached a terminal state
(completed, failed, or aborted). Judging an intermediate result makes the
verdict depend on how far the child happened to get when the verifier looked,
which is non-deterministic and, for long commands, systematically premature.

## Suggested fix

Make the verifier wait for a terminal child state before judging:

- If the child result is `running`, do not emit a verdict; wait for the next
  child update and re-evaluate.
- Track child liveness (child session id / completion signal) and gate
  verification on it, so a `running` snapshot is treated as "not yet
  verifiable" rather than as output to score.
- Optionally surface the wait explicitly ("child still running, verification
  deferred") so the coordinator does not read the absence of a verdict as a
  failure.

This is a proposal; it has not been implemented or verified by the reporter.

## Repro

1. Dispatch a child task whose work includes a command that runs longer than the
   shell timeout (for example a Maven build of ~2 min 30 s against a 120 s
   timeout).
2. Invoke the router verifier while the child is still `running`.
3. Observe that the verifier judges the intermediate result instead of waiting
   for the child to complete.

Design reference: refonte-b design §2, evidence row D4.
