import { describe, expect, it } from "vitest";
import { corpus, corpusSchema } from "../fixtures/validSqlCorpus";
import { pickRunTarget, runnableStatements, sendable } from "../../src/utils/runScope";
import { sqlDiagnostics } from "../../src/utils/sqlDiagnostics";

// Valid SQL must reach the engine as the engine's own tools would send it, and
// must never be marked as an error (M15 #702/#705). Every case of the corpus
// runs through the three places that could break it: the script split, the
// statement under the cursor, and the editor's diagnostics.

/** The statement as it stands in the script: without the `;` sendable() adds. */
const inScript = (stmt: string) => stmt.replace(/\n?;$/, "");

describe.each(corpus)("$engine: $name", ({ engine, sql, statements }) => {
  it("splits into exactly the statements the engine expects", () => {
    expect(runnableStatements(sql, engine)).toEqual(statements);
  });

  it("runs each statement whole from a cursor inside it", () => {
    for (const stmt of statements.map(inScript)) {
      const at = sql.indexOf(stmt);
      expect(at).toBeGreaterThanOrEqual(0);
      // The first character, the middle and the last one.
      for (const pos of [at, at + Math.floor(stmt.length / 2), at + stmt.length]) {
        const picked = pickRunTarget(sql, pos, pos, undefined, engine).text;
        expect(statements).toContain(sendable(picked, engine));
      }
    }
  });

  it("marks nothing in it as an error", () => {
    const errors = sqlDiagnostics(sql, { schema: corpusSchema, engine })
      .filter((d) => d.severity === "error")
      .map((d) => `${d.messageKey}: ${sql.slice(d.from, d.to)}`);
    expect(errors).toEqual([]);
  });
});
