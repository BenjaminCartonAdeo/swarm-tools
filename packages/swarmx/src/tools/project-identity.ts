/**
 * Identity-aware project-key resolution.
 *
 * Split from `runtime.ts` (module-size budget) and kept free of runtime
 * imports: callers pass the session id they already resolved.
 */
import { isAbsolute } from "node:path";

import { emitDecision } from "../session-events";
import { LocalToolError } from "../types";
import type { SwarmxRuntime } from "../types";
import { classifyProjectKey, type WorkspaceIdentity } from "../workspace";

/** Stale plugin copy: `.opencode1/...` must never be treated as the active project. */
const STALE_PLUGIN_COPY_PREFIX = ".opencode1";

/**
 * Rejects ambiguous project-key shapes before any filesystem resolution.
 *
 * Mixed separators (`/` and `\`) and stale `.opencode1` copies are refused so a
 * mission can never be scoped to a half-copied plugin tree.
 */
function assertProjectKeyShape(tool: string, projectKey: string): void {
  if (projectKey.includes("/") && projectKey.includes("\\")) {
    throw new LocalToolError(tool, "invalid_input", "project_key must not mix path separators");
  }
  const segments = projectKey.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment.toLowerCase().startsWith(STALE_PLUGIN_COPY_PREFIX))) {
    throw new LocalToolError(tool, "conflict", "project_key must not point at a stale .opencode1 copy");
  }
}

function stripTrailingSeparators(value: string): string {
  const stripped = value.replace(/[\\/]+$/, "");
  return stripped.length === 0 ? value : stripped;
}

/**
 * Resolves `project_key` against a known workspace identity.
 *
 * `project_key` is optional and non-authoritative: absent derives from the
 * session, and same-repository locations (worktree, subdirectory, bare name,
 * parent checkout) are accepted aliases recorded as `identity_alias`. Only a
 * different `repoIdentity` is an `identity_conflict`, whose message carries both
 * identities.
 */
async function resolveCanonicalProjectKeyForIdentity(
  runtime: SwarmxRuntime,
  identity: WorkspaceIdentity,
  tool: string,
  projectKey: unknown,
  sessionID?: string,
): Promise<string> {
  const requested = typeof projectKey === "string" ? projectKey.trim() : "";
  if (requested.length > 0) {
    assertProjectKeyShape(tool, requested);
    if (
      isAbsolute(requested) &&
      (stripTrailingSeparators(requested) !== requested ||
        requested.split(/[\\/]+/).some((segment) => segment === "." || segment === ".."))
    ) {
      throw new LocalToolError(tool, "invalid_input", "project_key must be the canonical active project root");
    }
  }
  const classified = await classifyProjectKey(identity, requested);
  switch (classified.kind) {
    case "canonical":
      return identity.repoRoot;
    case "alias":
      emitDecision(runtime.sessionEvents, {
        ...(sessionID === undefined ? {} : { sessionID }),
        decisionType: "identity_alias",
        payload: {
          tool,
          alias_kind: classified.aliasKind,
          project_key: requested,
          repo_identity: identity.repoIdentity,
          repo_root: identity.repoRoot,
          workspace_root: identity.workspaceRoot,
        },
      });
      return identity.repoRoot;
    case "foreign":
      throw new LocalToolError(
        tool,
        "conflict",
        `identity_conflict: project_key must name the active project root; it belongs to repository ${classified.repoIdentity} but the active repository is ${identity.repoIdentity} (requested=${classified.resolvedPath}, active=${identity.repoRoot})`,
      );
    case "unresolved":
      throw new LocalToolError(tool, "not_found", "project_key must name the active project root");
  }
}

export { assertProjectKeyShape, resolveCanonicalProjectKeyForIdentity, stripTrailingSeparators };
