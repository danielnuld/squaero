// Decide what SQL to run (issues #130, #691). Pure logic, no CodeMirror
// dependency: the editor passes in the document text and the current selection
// range, and gets back the text to execute, where it sits in the document (so
// the editor can highlight what will run) and a scope tag that names it.
//
// Three scopes, chosen explicitly (M14, R-04):
//   - "selection": a non-empty selection runs verbatim.
//   - "statement": the statement under the cursor.
//   - "document": the whole script, however many statements it holds — they go
//     to the engine one by one and each gets its own result tab (issue #450).
//
// Ctrl/Cmd+Enter asks for no scope in particular and gets the selection, else
// the statement under the cursor. That rule was dropped once (writing three
// queries and pressing «Ejecutar» ran one of them, with nothing to say the
// other two had been skipped); it is back because the button now NAMES the
// scope («Ejecutar sentencia») and the editor highlights the statement that
// will run, so nothing is skipped in silence. The whole script is one explicit
// step away: Ctrl/Cmd+Shift+Enter or the run button's menu.

import { engineFamily } from "./engineFamily";
import { classifySql } from "./safeMode";

export type RunScope = "selection" | "statement" | "document";

export interface RunTarget {
  /** The raw SQL slice to execute; the caller trims/validates it. */
  text: string;
  scope: RunScope;
  /** Where `text` sits in the document: `doc.slice(from, to) === text`. */
  from: number;
  to: number;
}

/** A top-level statement segment, as a half-open range into the source. */
export interface Statement {
  /** Offset of the segment start (inclusive). */
  from: number;
  /** Offset of the segment end (exclusive), at the separating ';' or EOF. */
  to: number;
  /** The raw slice `source.slice(from, to)`. */
  text: string;
}

// Parser states while scanning for statement-separating semicolons. Semicolons
// inside string literals, quoted identifiers or comments do not split.
const enum S {
  Normal,
  Single, // '...'
  Double, // "..."
  Back, //   `...`  (MySQL/MariaDB quoted identifier)
  Bracket, // [...]  (SQL Server / SQLite quoted identifier)
  Line, //   -- ... EOL  (and # ... EOL on MySQL)
  Block, //  /* ... */
  Brace, //  { ... }     (Informix comment)
}

/**
 * The head of a statement that creates a routine, and which kind it creates.
 * The kind word must not come after TABLE/VIEW/INDEX/…: a column named `event`
 * in a CREATE TABLE does not make it a routine.
 */
const ROUTINE_HEAD =
  /\bcreate\b(?:(?!\b(?:table|view|index|sequence|schema|database|type|synonym|user|role)\b)[\s\S]){0,300}?\b(procedure|function|trigger|event)\b/i;

/** Words after END that close an inner construct, not the routine body. */
const END_INNER = /^(?:if|loop|while|foreach|for|case|repeat|exception)\b/i;

/** `END PROCEDURE` / `END FUNCTION` / `END TRIGGER`: Informix ends a body so. */
const END_BODY = /^(?:procedure|function|trigger)\b/i;

/** BEGIN that starts a transaction, not a block: no END closes it. */
const BEGIN_TX = /^(?:tran|transaction|work|distributed|dialog|conversation)\b/i;

/** A `DELIMITER x` client directive (the mysql client's, not the server's). */
const DELIMITER_LINE = /^delimiter[ \t]+(\S+)[ \t]*(?:\r?\n|$)/i;

/** A `GO [n]` batch separator line (SQL Server tools'), with an optional comment. */
const GO_LINE = /^go(?:[ \t]+\d+)?[ \t]*(?:--[^\n]*)?(?:\r?\n|$)/i;

const isWordChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_$]/.test(c);

/**
 * Split SQL into contiguous top-level statements separated by `;`. The returned
 * segments cover the whole source (so the last, semicolon-less statement is
 * included); only the separators themselves fall between them. Semicolons inside
 * single/double/backtick quotes, line comments (`-- … EOL`), block comments
 * (`/* … *​/`), dollar-quoted strings (Postgres `$tag$…$tag$`) and routine bodies
 * are ignored. Quotes may be escaped by doubling (`''`, `""`, `` `` ` ``).
 *
 * The lexical rules follow `engine`, because what is valid in one engine is a
 * runaway string or a lost statement in another:
 *   - a backslash escapes the next character inside quotes only on MySQL (its
 *     default `sql_mode`), in PostgreSQL `E'…'` strings, and when the engine is
 *     unknown; elsewhere `'C:\'` is a complete string;
 *   - `#` starts a line comment on MySQL only (it is a temp table on SQL Server
 *     and an operator on PostgreSQL);
 *   - `[…]` is a quoted identifier on SQL Server and SQLite;
 *   - `{…}` is a comment on Informix.
 *
 * Client directives are honoured as the engines' own tools do, as segments of
 * their own that {@link isDirective} recognizes: `DELIMITER x` on MySQL changes
 * the separator until the next DELIMITER (so a dump's `DELIMITER ;;` routines
 * split right), and a `GO` line on SQL Server ends a batch.
 *
 * The routine rule (issue #456): a stored procedure, function or trigger is one
 * statement whose body is full of semicolons, so splitting on them turned every
 * routine DDL into a fistful of syntax errors — which is why a routine's own
 * definition could not be run back. Inside a `CREATE … PROCEDURE/FUNCTION/
 * TRIGGER/EVENT`, a `;` separates nothing until the body closes: `BEGIN` opens
 * one and the matching `END` closes it (`END IF`/`END LOOP`/… close inner
 * constructs and do not count, nor does the `END` of a `CASE` expression, nor
 * does `BEGIN TRAN` open anything), and `END PROCEDURE`/`END FUNCTION` closes
 * an Informix body, which has no BEGIN at all. Hence `engine` again: only
 * Informix routines swallow semicolons with no BEGIN in sight; everywhere else a
 * bodyless one-line trigger still ends at its first `;`.
 *
 * Still a heuristic, not a parser — but the shapes it now misses (a `BEGIN` in a
 * string it cannot see, a dialect that ends its body some third way) no longer
 * include the routine DDL every engine hands back.
 */
export function splitStatements(sql: string, engine?: string): Statement[] {
  const out: Statement[] = [];
  const family = engineFamily(engine ?? "");
  const informix = family === "informix";
  const mysql = family === "mysql";
  const mssql = family === "mssql";
  // Unknown engine: keep the most permissive reading (MySQL's escapes and
  // DELIMITER), which is what this did before it knew engines apart.
  const unknown = !["mysql", "postgres", "sqlite", "mssql", "informix"].includes(family);
  const backslashAlways = mysql || unknown;
  const brackets = mssql || family === "sqlite";
  const delimiterDirective = mysql || unknown;
  let state = S.Normal;
  let start = 0;
  // The statement separator: `;`, unless a DELIMITER directive changed it.
  let delimiter = ";";
  // Whether the open single-quoted string honours backslash escapes.
  let backslash = false;
  // Block comment nesting (PostgreSQL nests them).
  let blockDepth = 0;
  // Routine-body tracking for the statement being scanned, reset at every split.
  // `kind` is resolved lazily — only when a `;`, BEGIN or END asks — so the head
  // it tests against is already in the segment.
  let kind: string | null | undefined;
  let depth = 0; // unmatched BEGINs
  let cases = 0; // unmatched CASEs inside the body
  let sawBegin = false;
  let bodyDone = false;
  let prevWord = "";
  const routineKind = (to: number): string | null => {
    if (kind === undefined) kind = (ROUTINE_HEAD.exec(sql.slice(start, to))?.[1] ?? null);
    return kind ? kind.toLowerCase() : null;
  };
  const push = (to: number) => {
    out.push({ from: start, to, text: sql.slice(start, to) });
    kind = undefined;
    depth = 0;
    cases = 0;
    sawBegin = false;
    bodyDone = false;
    prevWord = "";
  };
  // At the start of a line, with only blanks before it on that line.
  const atLineStart = (i: number) => /(?:^|\n)[ \t]*$/.test(sql.slice(Math.max(0, i - 200), i));
  // Nothing but blanks and comments since the last split.
  const segmentEmpty = (i: number) => isCommentOnly(sql.slice(start, i), engine);
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    const next = sql[i + 1];
    switch (state) {
      case S.Normal:
        if (delimiter !== ";" && sql.startsWith(delimiter, i)) {
          push(i);
          start = i + delimiter.length;
          i = start - 1;
        } else if (c === "'") {
          // E'…' (PostgreSQL) takes backslash escapes; a standard string does not.
          const eString =
            family === "postgres" && (sql[i - 1] === "E" || sql[i - 1] === "e") && !isWordChar(sql[i - 2]);
          backslash = backslashAlways || eString;
          state = S.Single;
        } else if (c === '"') state = S.Double;
        else if (c === "`") state = S.Back;
        else if (c === "[" && brackets) state = S.Bracket;
        else if (c === "{" && informix) state = S.Brace;
        else if ((c === "-" && next === "-") || (c === "#" && mysql)) {
          state = S.Line;
          if (c === "-") i++;
        } else if (c === "/" && next === "*") {
          state = S.Block;
          blockDepth = 1;
          i++;
        } else if (c === "$" && !isWordChar(sql[i - 1])) {
          // Dollar-quoted string (Postgres): skip to the matching close tag. An
          // unclosed one is a literal `$`, not a runaway string.
          const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i))?.[0];
          const close = tag ? sql.indexOf(tag, i + tag.length) : -1;
          if (tag && close >= 0) i = close + tag.length - 1;
        } else if (/[A-Za-z]/.test(c) && !isWordChar(sql[i - 1])) {
          const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))![0];
          const lower = word.toLowerCase();
          // Client directives, each on a line of its own at a statement start.
          if (lower === "delimiter" && delimiterDirective && atLineStart(i) && segmentEmpty(i)) {
            const m = DELIMITER_LINE.exec(sql.slice(i));
            if (m) {
              const end = i + m[0].length;
              push(end); // the directive and what led it: a segment of its own
              start = end;
              delimiter = m[1];
              i = end - 1;
              break;
            }
          }
          if (lower === "go" && mssql && atLineStart(i)) {
            const m = GO_LINE.exec(sql.slice(i));
            if (m) {
              const end = i + m[0].length;
              push(i); // the batch before it
              start = i;
              push(end); // the GO line itself
              start = end;
              i = end - 1;
              break;
            }
          }
          if (delimiter === ";" && (lower === "begin" || lower === "end" || lower === "case") && routineKind(i)) {
            const after = sql.slice(i + word.length).trimStart();
            if (lower === "case") {
              if (prevWord !== "end") cases++;
            } else if (lower === "begin") {
              if (!BEGIN_TX.test(after)) {
                depth++;
                sawBegin = true;
              }
            } else if (END_INNER.test(after)) {
              /* END IF / END LOOP / …: closes what BEGIN never opened. */
              if (/^case\b/i.test(after) && cases > 0) cases--;
            } else if (END_BODY.test(after)) {
              depth = 0;
              bodyDone = true;
            } else if (cases > 0) {
              cases--; // CASE … END, an expression
            } else {
              depth = Math.max(0, depth - 1);
              // An Informix body ends only at END PROCEDURE/FUNCTION; a BEGIN…END
              // inside it is just a block.
              const informixBody = informix && routineKind(i) !== "trigger";
              if (depth === 0 && !informixBody) bodyDone = true;
            }
          }
          prevWord = lower;
          i += word.length - 1;
        } else if (c === ";" && delimiter === ";") {
          // Inside an unfinished routine body the semicolon separates nothing.
          const k = routineKind(i);
          const inBody = !bodyDone && (sawBegin || (informix && k !== null && k !== "trigger"));
          if (k && inBody) break;
          push(i);
          start = i + 1;
        }
        break;
      case S.Single:
        // '' is a doubled quote; a backslash escapes where the engine says so.
        if (c === "\\" && backslash) i++;
        else if (c === "'") {
          if (next === "'") i++;
          else state = S.Normal;
        }
        break;
      case S.Double:
        if (c === "\\" && backslashAlways) i++;
        else if (c === '"') {
          if (next === '"') i++;
          else state = S.Normal;
        }
        break;
      case S.Back:
        // Backtick identifiers escape only by doubling; no backslash escape.
        if (c === "`") {
          if (next === "`") i++;
          else state = S.Normal;
        }
        break;
      case S.Bracket:
        if (c === "]") {
          if (next === "]") i++;
          else state = S.Normal;
        }
        break;
      case S.Line:
        if (c === "\n") state = S.Normal;
        break;
      case S.Block:
        if (c === "*" && next === "/") {
          i++;
          if (--blockDepth === 0) state = S.Normal;
        } else if (c === "/" && next === "*" && family === "postgres") {
          blockDepth++;
          i++;
        }
        break;
      case S.Brace:
        if (c === "}") state = S.Normal;
        break;
    }
  }
  push(sql.length);
  return out;
}

/**
 * True when a piece of SQL is nothing but comments and whitespace (issue #653).
 * `--` and `/* *​/` everywhere, plus `#` on MySQL/MariaDB and `{ }` on Informix.
 * Engines reject such a piece (Informix: syntax error, MySQL: "Query was
 * empty"), and it is what a comment after a statement's `;` splits into.
 * MySQL's `/*! … *​/` is not a comment: the server runs what is inside it (the
 * `/*!40101 SET … *​/` lines of every dump).
 */
export function isCommentOnly(sql: string, engine?: string): boolean {
  const family = engineFamily(engine ?? "");
  const comment =
    family === "mysql"
      ? /--[^\n]*|#[^\n]*|\/\*(?!!)[\s\S]*?\*\//g
      : family === "informix"
        ? /--[^\n]*|\{[^}]*\}|\/\*[\s\S]*?\*\//g
        : /--[^\n]*|\/\*[\s\S]*?\*\//g;
  return sql.replace(comment, "").trim() === "";
}

/**
 * True when a segment is a client directive and not SQL for the server: a
 * `DELIMITER x` line (MySQL) or a `GO` batch separator (SQL Server). Sending
 * either is a syntax error, so they are never run — they only steer the split.
 */
export function isDirective(sql: string, engine?: string): boolean {
  const family = engineFamily(engine ?? "");
  const body = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim();
  if (family === "mssql") return /^go(?:\s+\d+)?$/i.test(body);
  if (family === "postgres" || family === "sqlite" || family === "informix") return false;
  return /^delimiter\s+\S+$/i.test(body.replace(/#[^\n]*/g, "").trim());
}

/** A segment worth sending to the engine: not just comments, not a directive. */
export function isRunnable(sql: string, engine?: string): boolean {
  return !isCommentOnly(sql, engine) && !isDirective(sql, engine);
}

/**
 * A statement as the engine must receive it on its own. The split drops every
 * `;`, and one engine needs one back: SQL Server refuses a MERGE that is not
 * terminated by a semicolon (error 10713), so it gets its `;` again — on a line
 * of its own when the statement ends in a `--` comment, which would swallow it.
 */
export function sendable(sql: string, engine?: string): string {
  if (engineFamily(engine ?? "") !== "mssql") return sql;
  const text = sql.trimEnd();
  if (text.endsWith(";")) return sql;
  const body = text.replace(/^(?:\s|--[^\n]*|\/\*[\s\S]*?\*\/)+/, "");
  if (!/^(?:merge\b|with\b[\s\S]*\bmerge\b)/i.test(body)) return sql;
  const lastLine = text.slice(text.lastIndexOf("\n") + 1);
  return text + (lastLine.includes("--") ? "\n;" : ";");
}

/** The statements of a script worth sending, trimmed, in order. */
export function runnableStatements(sql: string, engine?: string): string[] {
  return splitStatements(sql, engine)
    .map((s) => s.text.trim())
    .filter((s) => isRunnable(s, engine))
    .map((s) => sendable(s, engine));
}

/**
 * The statement under the cursor at `pos`, as a range with the surrounding
 * whitespace trimmed (the closing `;` excluded). A cursor right after a `;`, or
 * on a blank line or comment between statements, belongs to the statement
 * before it — the one just written — else to the next. Null when the document
 * holds nothing runnable.
 */
export function statementAt(
  doc: string,
  pos: number,
  engine?: string,
): { from: number; to: number } | null {
  const ranges = splitStatements(doc, engine)
    .filter((s) => isRunnable(s.text, engine))
    .map((s) => {
      const lead = s.text.length - s.text.trimStart().length;
      return { from: s.from + lead, to: s.from + s.text.trimEnd().length };
    });
  if (ranges.length === 0) return null;
  // `to + 1` takes in the `;` that closes it: the cursor right after it.
  const inside = ranges.find((r) => pos >= r.from && pos <= r.to + 1);
  if (inside) return inside;
  const before = ranges.filter((r) => r.to < pos);
  return before.length ? before[before.length - 1] : ranges[0];
}

/**
 * Choose the SQL to execute given the document and the selection range. Ranges
 * are character offsets; `selFrom === selTo` means no selection.
 *
 * `want` names the scope; omitted (Ctrl/Cmd+Enter) it is the selection when
 * there is one, else the statement under the cursor. Asking for the selection
 * with nothing selected gets the statement: the menu disables that entry, and
 * running nothing is never what was meant. A document with nothing runnable
 * yields the whole (blank) document, which the caller rejects as empty.
 */
export function pickRunTarget(
  doc: string,
  selFrom: number,
  selTo: number,
  want?: RunScope,
  engine?: string,
): RunTarget {
  const from = Math.min(selFrom, selTo);
  const to = Math.max(selFrom, selTo);
  const whole: RunTarget = { text: doc, scope: "document", from: 0, to: doc.length };
  if (want === "document") return whole;
  if (from !== to && want !== "statement") {
    return { text: doc.slice(from, to), scope: "selection", from, to };
  }
  const stmt = statementAt(doc, from, engine);
  if (!stmt) return whole;
  return { text: doc.slice(stmt.from, stmt.to), scope: "statement", ...stmt };
}

/**
 * Where an error belongs in the document (issue #691): the start of the line
 * the engine blamed (`line`, 1-based within `sql`, see errorLine), else the
 * start of the failed statement. `sql` is the statement as it was sent, so it
 * is found by its text — the first occurrence, which is the one that ran unless
 * the script repeats itself. Null when the document no longer holds it.
 */
export function errorOffset(doc: string, sql: string, line: number | null): number | null {
  const text = sql.trim();
  const at = text ? doc.indexOf(text) : -1;
  if (at < 0) return null;
  if (line === null || line <= 1) return at;
  let pos = at;
  for (let n = 1; n < line; n++) {
    const nl = doc.indexOf("\n", pos);
    // A line past the statement's end: the statement is all there is to show.
    if (nl < 0 || nl >= at + text.length) return at;
    pos = nl + 1;
  }
  return pos;
}

/**
 * The first statement of a script that changes something (M14 EditorRunMenu):
 * its leading verb, upper case, and where it starts. BEGIN/COMMIT/ROLLBACK end
 * or open a transaction, they write nothing themselves. Null: the script only
 * reads. Fail-closed like safe mode: what cannot be proven a read is a write.
 */
// Not txMode's classifier: it pulls in i18n, and runScope must stay DOM-free
// (the iOS logic bundle). A transaction verb writes nothing itself.
const TX_VERB = /^(?:begin|start\s+transaction|commit|end|rollback|abort)\b/i;

export function firstWrite(doc: string, engine?: string): { verb: string; from: number } | null {
  for (const s of splitStatements(doc, engine)) {
    if (!isRunnable(s.text, engine)) continue;
    if (classifySql(s.text, engine) !== "write") continue;
    // Past the comments and blank lines that lead the statement.
    const body = s.text.replace(/^(?:\s|--[^\n]*|\/\*[\s\S]*?\*\/)+/, "");
    if (TX_VERB.test(body)) continue;
    const verb = /^[A-Za-z_]+/.exec(body)?.[0].toUpperCase() ?? body.slice(0, 12);
    return { verb, from: s.from + s.text.length - body.length };
  }
  return null;
}

/** What a run would execute right now, as the editor reports it (issue #691). */
export interface RunInfo {
  hasSelection: boolean;
  /** Lines (1-based) of the statement under the cursor; null: nothing runnable. */
  statement: { first: number; last: number } | null;
  /** Runnable statements in the whole document. */
  statements: number;
  /** The script's first write: its verb and line (1-based); null/absent: none. */
  firstWrite?: { verb: string; line: number } | null;
}

/** One entry of the run button's menu: a scope, and what it would run now. */
export interface RunChoice {
  scope: RunScope;
  /** i18n key of the entry's name. */
  label: string;
  /** i18n key + params of what it covers now («líneas 2–5», «3 sentencias»). */
  hint: { key: string; params?: Record<string, number> };
  /** Shortcut label (shortcuts.ts notation) that runs it, or "" for none. */
  keys: string;
  disabled: boolean;
  /** The one Ctrl/Cmd+Enter and the main button run. */
  current: boolean;
}

/**
 * What Ctrl/Cmd+Enter (and the main button) runs: the selection when there is
 * one, else the statement under the cursor — or the whole script, when the
 * user chose that in Ajustes › Editor (`keyScope` "script").
 */
export function keyRunScope(hasSelection: boolean, keyScope: "statement" | "script" = "statement"): RunScope {
  if (hasSelection) return "selection";
  return keyScope === "script" ? "document" : "statement";
}

/** The label of the main run button: it always names what it will run. */
export function runButtonLabel(info: RunInfo, keyScope: "statement" | "script" = "statement"): string {
  const scope = keyRunScope(info.hasSelection, keyScope);
  return scope === "selection"
    ? "editor.runSelection"
    : scope === "document"
      ? "editor.runScript"
      : "editor.runStatement";
}

/** The run button's menu (R-04): current statement · selection · whole script. */
export function runChoices(info: RunInfo, keyScope: "statement" | "script" = "statement"): RunChoice[] {
  const current = keyRunScope(info.hasSelection, keyScope);
  const st = info.statement;
  return [
    {
      scope: "statement",
      label: "editor.scope.statement",
      hint: !st
        ? { key: "editor.scope.nothing" }
        : st.first === st.last
          ? { key: "editor.scope.line", params: { n: st.first } }
          : { key: "editor.scope.lines", params: { from: st.first, to: st.last } },
      keys: current === "statement" ? "Mod+Enter" : "",
      disabled: !st,
      current: current === "statement",
    },
    {
      scope: "selection",
      label: "editor.scope.selection",
      hint: { key: info.hasSelection ? "editor.scope.selected" : "editor.scope.noSelection" },
      keys: info.hasSelection ? "Mod+Enter" : "",
      disabled: !info.hasSelection,
      current: info.hasSelection,
    },
    {
      scope: "document",
      label: "editor.scope.script",
      hint:
        info.statements === 1
          ? { key: "editor.scope.statementsOne" }
          : { key: "editor.scope.statements", params: { n: info.statements } },
      keys: current === "document" ? "Mod+Enter" : "Mod+Shift+Enter",
      disabled: info.statements === 0,
      current: current === "document",
    },
  ];
}
