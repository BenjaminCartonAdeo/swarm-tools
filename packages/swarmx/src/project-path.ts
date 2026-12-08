/**
 * Branded project path: the repo path Hive keys its cells by.
 *
 * The OpenCode project id (`ctx.location.project.id`, a plain `string`) keys
 * swarmx tables; the repository path (`ctx.location.project.canonical`) keys
 * Hive. The brand makes the two incompatible at compile time so an effect can
 * never read Hive under the project id.
 */
declare const projectPathBrand: unique symbol;

export type ProjectPath = string & { readonly [projectPathBrand]: true };

/**
 * Narrows an unknown value to a {@link ProjectPath}.
 *
 * Only a non-blank string qualifies; everything else (including a blank or
 * whitespace-only string) returns `undefined`.
 */
export function asProjectPath(value: unknown): ProjectPath | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }
  return value as ProjectPath;
}
