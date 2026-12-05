import { it } from "vitest";
import { writeFileSync } from "node:fs";
import { corpus } from "../fixtures/validSqlCorpus";
import { runnableStatements } from "../../src/utils/runScope";

// Writes what Squaero would send for each corpus case, for
// scripts/corpus/run_corpus.py to run against real engines (CI job
// sql-corpus). Only when CORPUS_OUT names the file; a no-op otherwise.
it.skipIf(!process.env.CORPUS_OUT)("exports the corpus as Squaero sends it", () => {
  const out = corpus.map((c) => ({ engine: c.engine, name: c.name, statements: runnableStatements(c.sql, c.engine) }));
  writeFileSync(process.env.CORPUS_OUT!, JSON.stringify(out, null, 1));
});
