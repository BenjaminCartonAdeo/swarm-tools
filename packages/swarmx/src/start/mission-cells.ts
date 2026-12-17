/**
 * Structural normalization of coordinator-authored cell seeds.
 *
 * `normalizeCells` turns the hostile JSON a coordinator passes as `cells` into
 * `CellSpec`s, or into one `invalid_input` violation naming the first defect.
 * Semantic rules (empty files, duplicate keys, budgets) live in `rules.ts`;
 * this module owns shape only.
 */
import type { CellKind, CellSpec, Violation } from "./types.js";

const KINDS: ReadonlySet<string> = new Set(["work", "research", "audit", "publish"]);

/** Row rendered by the confirmation table. */
export interface MissionTableCell {
  readonly key: string;
  readonly agent: string | null;
  readonly kind: CellKind;
  readonly title?: string;
  readonly depends_on?: readonly string[];
  readonly files?: readonly string[];
}

/** Builds table rows for a set of cell specs and their resolved agents. */
export function cellTableRows(
  cells: readonly CellSpec[],
  agents: Readonly<Record<string, string>>,
): MissionTableCell[] {
  return cells.map((cell) => ({
    key: cell.key,
    agent: agents[cell.key] ?? null,
    kind: cell.kind,
    title: cell.title,
    depends_on: cell.depends_on,
    files: cell.files,
  }));
}

/** Escapes a value for one Markdown table cell. */
export function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function summarizeFiles(files: readonly string[] | undefined, max = 3): string {
  if (files === undefined || files.length === 0) return "–";
  const shown = files.slice(0, max).map(escapeTableCell).join(", ");
  return files.length > max ? `${shown} +${files.length - max}` : shown;
}

function cellLabel(cell: MissionTableCell): string {
  const key = escapeTableCell(cell.key);
  const title = cell.title?.trim();
  return title === undefined || title.length === 0 ? key : `${key} — ${escapeTableCell(title)}`;
}

function agentLabel(agent: string | null): string {
  if (agent === null) return "à décider";
  const trimmed = agent.trim();
  return trimmed.length === 0 ? "(requis)" : escapeTableCell(trimmed);
}

function dependencyLabel(dependsOn: readonly string[] | undefined): string {
  return dependsOn === undefined || dependsOn.length === 0
    ? "–"
    : dependsOn.map(escapeTableCell).join(", ");
}

/** Renders the cell list as a Markdown table capped at `maxRows`. */
export function renderCellTable(cells: readonly MissionTableCell[], maxRows = 50): string {
  const lines = [
    "| # | Cellule | Sous-agent | Type | Dépend de | Fichiers |",
    "|---|---------|-----------|------|-----------|----------|",
  ];
  if (cells.length === 0) {
    lines.push("| – | aucune cellule | – | – | – | – |");
    return lines.join("\n");
  }
  const limit = Math.max(1, maxRows);
  for (const [index, cell] of cells.slice(0, limit).entries()) {
    lines.push(
      `| ${index + 1} | ${cellLabel(cell)} | ${agentLabel(cell.agent)} | ${escapeTableCell(cell.kind)} | ${dependencyLabel(cell.depends_on)} | ${summarizeFiles(cell.files)} |`,
    );
  }
  const remaining = cells.length - limit;
  if (remaining > 0) {
    lines.push(`| … | ${remaining} cellule(s) supplémentaire(s) | | | | |`);
  }
  return lines.join("\n");
}

function waveOf(
  key: string,
  byKey: ReadonlyMap<string, MissionTableCell>,
  waves: Map<string, number>,
  visiting: Set<string>,
): number {
  const cached = waves.get(key);
  if (cached !== undefined) return cached;
  if (visiting.has(key)) return 0;
  visiting.add(key);
  let level = -1;
  for (const dependency of byKey.get(key)?.depends_on ?? []) {
    if (!byKey.has(dependency)) continue;
    level = Math.max(level, waveOf(dependency, byKey, waves, visiting));
  }
  visiting.delete(key);
  const wave = level + 1;
  waves.set(key, wave);
  return wave;
}

/** Renders execution waves derived from `depends_on`. */
export function renderCellWaves(cells: readonly MissionTableCell[]): string {
  if (cells.length === 0) return "Vagues : –";
  const byKey = new Map(cells.map((cell) => [cell.key, cell]));
  const waves = new Map<string, number>();
  for (const cell of cells) waveOf(cell.key, byKey, waves, new Set());
  const groups = new Map<number, string[]>();
  for (const cell of cells) {
    const wave = waves.get(cell.key) ?? 0;
    const keys = groups.get(wave) ?? [];
    keys.push(cell.key);
    groups.set(wave, keys);
  }
  const formatted = [...groups.entries()]
    .sort(([left], [right]) => left - right)
    .map(([wave, keys]) => {
      const suffix = keys.length > 1 ? " (parallèle)" : "";
      return `V${wave + 1} = ${keys.join(", ")}${suffix}`;
    });
  return `Vagues : ${formatted.join(" → ")}`;
}

export function invalid(message: string, cells: string[] = []): Violation {
  return { code: "invalid_input", cells, message };
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function stringArray(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return null;
  return value as string[];
}

function parseDependencies(
  entry: Record<string, unknown>,
  prefix: string,
  key: string,
): { files: string[]; dependsOn: string[] } | { violations: Violation[] } {
  const files = stringArray(entry["files"]);
  if (files === null) return { violations: [invalid(`${prefix}.files must be an array of strings`, [key])] };
  const dependsOn = stringArray(entry["depends_on"]);
  if (dependsOn === null) return { violations: [invalid(`${prefix}.depends_on must be an array of strings`, [key])] };
  return { files, dependsOn };
}

function parseCellKind(
  entry: Record<string, unknown>,
  prefix: string,
  key: string,
): { kind: CellKind } | { violations: Violation[] } {
  const kind = entry["kind"] ?? "work";
  if (typeof kind !== "string" || !KINDS.has(kind)) {
    return { violations: [invalid(`${prefix}.kind must be work, research, audit or publish`, [key])] };
  }
  return { kind: kind as CellKind };
}

function buildCell(
  entry: Record<string, unknown>,
  fields: {
    key: string;
    title: string;
    description: string;
    files: string[];
    dependsOn: string[];
    kind: CellKind;
    agent: unknown;
    tier: unknown;
    complexity: unknown;
    verification: unknown;
  },
): CellSpec {
  const { agent, tier, complexity, verification } = fields;
  return {
    key: fields.key.trim(),
    title: fields.title.trim(),
    description: fields.description,
    files: fields.files,
    depends_on: fields.dependsOn,
    kind: fields.kind,
    ...(agent === undefined ? {} : { agent: agent as string }),
    ...(tier === undefined ? {} : { tier: tier as CellSpec["tier"] }),
    ...(complexity === undefined ? {} : { complexity: complexity as CellSpec["complexity"] }),
    ...(verification === undefined ? {} : { verification: verification as CellSpec["verification"] }),
    ...(entry["acceptance"] === undefined ? {} : { acceptance: entry["acceptance"] as CellSpec["acceptance"] }),
  };
}

/** Identity fields, checked first: key, then title, then description. */
function parseCellIdentity(
  entry: Record<string, unknown>,
  prefix: string,
): { key: string; title: string; description: string } | { violations: Violation[] } {
  const key = entry["key"];
  const title = entry["title"];
  const description = entry["description"];
  if (typeof key !== "string" || key.trim().length === 0) {
    return { violations: [invalid(`${prefix}.key must be a non-empty string`)] };
  }
  if (typeof title !== "string" || title.trim().length === 0) {
    return { violations: [invalid(`${prefix}.title must be a non-empty string`, [key])] };
  }
  if (typeof description !== "string") {
    return { violations: [invalid(`${prefix}.description must be a string`, [key])] };
  }
  return { key, title, description };
}

/** Optional scalar fields, in the historical order: agent, tier, complexity, verification. */
function parseCellOptions(
  entry: Record<string, unknown>,
  prefix: string,
  key: string,
): { agent: unknown; tier: unknown; complexity: unknown; verification: unknown } | { violations: Violation[] } {
  const agent = entry["agent"];
  if (agent !== undefined && (typeof agent !== "string" || agent.trim().length === 0)) {
    return { violations: [invalid(`${prefix}.agent must be a non-empty string when provided`, [key])] };
  }
  const tier = entry["tier"];
  if (tier !== undefined && tier !== "fast" && tier !== "medium" && tier !== "heavy") {
    return { violations: [invalid(`${prefix}.tier must be fast, medium or heavy`, [key])] };
  }
  const complexity = entry["complexity"];
  if (complexity !== undefined && ![1, 2, 3, 4, 5].includes(complexity as number)) {
    return { violations: [invalid(`${prefix}.complexity must be 1-5`, [key])] };
  }
  const verification = entry["verification"];
  if (verification !== undefined && verification !== "trust-receipt" && verification !== "rerun") {
    return { violations: [invalid(`${prefix}.verification must be trust-receipt or rerun`, [key])] };
  }
  return { agent, tier, complexity, verification };
}

/**
 * One seed to one cell or one violation. The defect order is the contract:
 * identity, then dependencies, then kind, then the optional scalar fields.
 */
export function parseCellSeed(raw: unknown, index: number): { cell: CellSpec } | { violations: Violation[] } {
  const prefix = `cells[${index}]`;
  const entry = asRecord(raw);
  if (entry === null) return { violations: [invalid(`${prefix} must be an object`)] };
  const identity = parseCellIdentity(entry, prefix);
  if ("violations" in identity) return identity;
  const dependencies = parseDependencies(entry, prefix, identity.key);
  if ("violations" in dependencies) return dependencies;
  const kind = parseCellKind(entry, prefix, identity.key);
  if ("violations" in kind) return kind;
  const options = parseCellOptions(entry, prefix, identity.key);
  if ("violations" in options) return options;

  return {
    cell: buildCell(entry, {
      key: identity.key,
      title: identity.title,
      description: identity.description,
      files: dependencies.files,
      dependsOn: dependencies.dependsOn,
      kind: kind.kind,
      agent: options.agent,
      tier: options.tier,
      complexity: options.complexity,
      verification: options.verification,
    }),
  };
}

/** Structural normalization: hostile shapes become `invalid_input` violations. */
export function normalizeCells(raw: readonly unknown[]): { cells: CellSpec[] } | { violations: Violation[] } {
  const cells: CellSpec[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const parsed = parseCellSeed(raw[index], index);
    if ("violations" in parsed) return parsed;
    cells.push(parsed.cell);
  }
  return { cells };
}
