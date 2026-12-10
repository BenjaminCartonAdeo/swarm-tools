/**
 * Projects the production-score gain of a repowise snapshot.
 *
 * Reads `docs/production-score-baseline.json` (or the path given as argv[2]),
 * groups the worst files into their batches, and prints the structure the
 * batches can recover and the projected mean.
 *
 * The mean denominator is the production file count: one recovered point on one
 * file is worth `1 / productionFiles`. That is the whole arithmetic of this
 * program; the script exists so no batch claims a gain it cannot sum.
 */
import { readFileSync } from "node:fs";

interface SnapshotFile {
  readonly path: string;
  readonly score: number;
  readonly structure: number;
  readonly history: number;
  readonly nloc: number;
}

interface Snapshot {
  readonly indexedCommit: string;
  readonly productionFiles: number;
  readonly productionAverage: number;
  readonly codeShapeAverage: number;
  readonly batches: Readonly<Record<string, readonly string[]>>;
  readonly files: readonly SnapshotFile[];
}

const path = process.argv[2] ?? "docs/production-score-baseline.json";
const snapshot = JSON.parse(readFileSync(path, "utf8")) as Snapshot;

const byPath = new Map(snapshot.files.map((file) => [file.path, file]));
const missing: string[] = [];
let total = 0;

for (const [batch, paths] of Object.entries(snapshot.batches)) {
  let sum = 0;
  for (const filePath of paths) {
    const file = byPath.get(filePath);
    if (file === undefined) {
      missing.push(`${batch}: ${filePath}`);
      continue;
    }
    sum += file.structure;
  }
  total += sum;
  console.log(`${batch.padEnd(10)} ${sum.toFixed(3).padStart(8)}  (${paths.length} files)`);
}

const gain = total / snapshot.productionFiles;
console.log("");
console.log(`indexed commit     ${snapshot.indexedCommit}`);
console.log(`production files   ${snapshot.productionFiles}`);
console.log(`production average ${snapshot.productionAverage}`);
console.log(`code-shape average ${snapshot.codeShapeAverage}`);
console.log(`recoverable points ${total.toFixed(3)}`);
console.log(`projected gain     +${gain.toFixed(3)} -> ${(snapshot.productionAverage + gain).toFixed(3)} if every structure deduction closes`);
if (missing.length > 0) {
  console.log("");
  console.log(`WARNING: ${missing.length} batch file(s) missing from the snapshot:`);
  for (const entry of missing) console.log(`  - ${entry}`);
}
