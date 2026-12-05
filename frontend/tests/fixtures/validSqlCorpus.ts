// A corpus of VALID SQL per engine (M15 #702/#705): every case here runs on its
// engine as written. Squaero must split each into exactly the statements the
// engine expects and must not mark any of it as an error — a wrong split is
// what turns a valid script into a "syntax error" the engine never deserved.
//
// `statements` is what must reach the engine, in order (trimmed, without the
// separator). Names are fictional (#819).

import type { EditorSchema } from "../../src/utils/sqlEditor";

export interface CorpusCase {
  engine: "mysql" | "mariadb" | "postgres" | "sqlite" | "mssql" | "informix";
  name: string;
  sql: string;
  statements: string[];
}

/** The tables every case may read. */
export const corpusSchema: EditorSchema = {
  tables: ["clientes", "pedidos", "lineas", "productos"],
  columns: {
    clientes: ["id", "nombre", "email", "ciudad", "creado", "datos"],
    pedidos: ["id", "cliente_id", "total", "estado", "fecha"],
    lineas: ["id", "pedido_id", "producto_id", "cantidad", "precio"],
    productos: ["id", "nombre", "precio", "stock"],
  },
};

/** A script of `statements`, each closed by `;` on its own line. */
const script = (...statements: string[]) => statements.map((s) => s + ";").join("\n");
const c = (engine: CorpusCase["engine"], name: string, sql: string, statements: string[]): CorpusCase => ({
  engine,
  name,
  sql,
  statements,
});
/** A case whose SQL is just its statements joined by `;`. */
const s = (engine: CorpusCase["engine"], name: string, ...statements: string[]): CorpusCase =>
  c(engine, name, script(...statements), statements);

const CREATE_PROC_MYSQL = `CREATE PROCEDURE resumen_cliente(IN p_id INT)
BEGIN
  DECLARE v_total DECIMAL(10,2) DEFAULT 0;
  DECLARE v_tipo VARCHAR(10);
  SELECT COALESCE(SUM(total), 0) INTO v_total FROM pedidos WHERE cliente_id = p_id;
  SET v_tipo = CASE WHEN v_total > 1000 THEN 'grande' ELSE 'normal' END;
  IF v_total > 0 THEN
    SELECT p_id, v_total, v_tipo;
  ELSE
    SELECT 'sin pedidos';
  END IF;
  etiqueta: LOOP
    LEAVE etiqueta;
  END LOOP etiqueta;
  CASE v_tipo
    WHEN 'grande' THEN SELECT 1;
    ELSE SELECT 2;
  END CASE;
END`;

const CREATE_PROC_MSSQL = `CREATE PROCEDURE dbo.cerrar_pedido @id INT
AS
BEGIN
  SET NOCOUNT ON;
  BEGIN TRAN;
  BEGIN TRY
    UPDATE pedidos SET estado = CASE WHEN total > 0 THEN 'cerrado' ELSE 'vacio' END WHERE id = @id;
    COMMIT;
  END TRY
  BEGIN CATCH
    ROLLBACK;
    THROW;
  END CATCH
END`;

const MERGE_MSSQL =
  "MERGE productos AS t USING (SELECT 1 AS id, 5 AS stock) AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.stock = s.stock WHEN NOT MATCHED THEN INSERT (id, nombre, stock) VALUES (s.id, 'x', s.stock)";

export const corpus: CorpusCase[] = [
  // ── MySQL / MariaDB ────────────────────────────────────────────────────────
  s("mysql", "joins, group by, having, order, limit",
    "SELECT c.nombre, COUNT(p.id) AS n, SUM(p.total) AS importe FROM clientes c LEFT JOIN pedidos p ON p.cliente_id = c.id GROUP BY c.nombre HAVING COUNT(p.id) > 1 ORDER BY importe DESC LIMIT 10 OFFSET 5"),
  s("mysql", "CTE and window functions",
    "WITH ultimos AS (SELECT cliente_id, total, ROW_NUMBER() OVER (PARTITION BY cliente_id ORDER BY fecha DESC) AS rn FROM pedidos) SELECT cliente_id, total FROM ultimos WHERE rn = 1"),
  s("mysql", "recursive CTE",
    "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10) SELECT i FROM n"),
  s("mysql", "backslash-escaped quotes",
    "SELECT 'it\\'s', \"a \\\"quoted\\\" word\", 'C:\\\\ruta\\\\'", "SELECT 2"),
  s("mysql", "backtick identifiers with ; and quotes",
    "SELECT `id` AS `a;b`, `nombre` AS `it's` FROM `clientes`", "SELECT 1"),
  c("mysql", "hash comments with quotes and semicolons",
    "SELECT 1 # it's mine; really\n;\nSELECT 2 -- and this; too\n;",
    ["SELECT 1 # it's mine; really", "SELECT 2 -- and this; too"]),
  s("mysql", "INSERT ... ON DUPLICATE KEY UPDATE",
    "INSERT INTO productos (id, nombre, precio, stock) VALUES (1, 'Lápiz', 1.5, 10), (2, 'Goma; blanda', 0.8, 5) ON DUPLICATE KEY UPDATE stock = stock + VALUES(stock)"),
  s("mysql", "UPDATE with JOIN and DELETE with JOIN",
    "UPDATE pedidos p JOIN clientes c ON c.id = p.cliente_id SET p.estado = 'vip' WHERE c.ciudad = 'Hermosillo'",
    "DELETE l FROM lineas l JOIN pedidos p ON p.id = l.pedido_id WHERE p.estado = 'cancelado'"),
  s("mysql", "JSON operators",
    "SELECT datos->'$.tel', datos->>'$.nombre', JSON_EXTRACT(datos, '$.a') FROM clientes WHERE JSON_CONTAINS(datos, '1', '$.b')"),
  c("mysql", "procedure with CASE expression, IF, LOOP and CASE statement",
    `${CREATE_PROC_MYSQL};\nCALL resumen_cliente(1);`,
    [CREATE_PROC_MYSQL, "CALL resumen_cliente(1)"]),
  c("mysql", "DELIMITER blocks from a dump",
    "DELIMITER ;;\nCREATE TRIGGER pedidos_ai AFTER INSERT ON pedidos FOR EACH ROW BEGIN\n  UPDATE clientes SET creado = NOW() WHERE id = NEW.cliente_id;\nEND ;;\nDELIMITER ;\nSELECT 1;",
    ["CREATE TRIGGER pedidos_ai AFTER INSERT ON pedidos FOR EACH ROW BEGIN\n  UPDATE clientes SET creado = NOW() WHERE id = NEW.cliente_id;\nEND", "SELECT 1"]),
  c("mysql", "DELIMITER // with a procedure",
    "DELIMITER //\nCREATE PROCEDURE p_uno() BEGIN SELECT 1; SELECT 2; END //\nDELIMITER ;\nCALL p_uno();",
    ["CREATE PROCEDURE p_uno() BEGIN SELECT 1; SELECT 2; END", "CALL p_uno()"]),
  c("mysql", "versioned comments of a dump run",
    "/*!40101 SET NAMES utf8mb4 */;\n/*!40014 SET FOREIGN_KEY_CHECKS=0 */;\nSELECT 1;",
    ["/*!40101 SET NAMES utf8mb4 */", "/*!40014 SET FOREIGN_KEY_CHECKS=0 */", "SELECT 1"]),
  s("mysql", "CREATE TABLE with a column named event",
    "CREATE TABLE bitacora (id INT PRIMARY KEY, event VARCHAR(20), `trigger` INT)",
    "SELECT id, event FROM bitacora"),
  s("mysql", "event with a BEGIN … END body",
    "CREATE EVENT purga ON SCHEDULE EVERY 1 DAY DO BEGIN DELETE FROM pedidos WHERE estado = 'borrador'; END",
    "SELECT 1"),
  s("mysql", "function with IF() and RETURN",
    "CREATE FUNCTION doble(x INT) RETURNS INT DETERMINISTIC BEGIN RETURN IF(x > 0, x * 2, 0); END",
    "SELECT doble(2)"),
  s("mysql", "transaction statements",
    "START TRANSACTION", "UPDATE productos SET stock = stock - 1 WHERE id = 1", "COMMIT"),
  s("mysql", "PREPARE / EXECUTE / user variables",
    "SET @q = 'SELECT 1'", "PREPARE st FROM @q", "EXECUTE st", "DEALLOCATE PREPARE st"),
  s("mariadb", "MariaDB RETURNING and sequences",
    "DELETE FROM pedidos WHERE estado = 'borrador' RETURNING id",
    "CREATE SEQUENCE seq_pedidos START WITH 1 INCREMENT BY 1"),
  s("mysql", "information_schema and SHOW",
    "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE()",
    "SHOW FULL PROCESSLIST"),
  s("mysql", "derived table and EXISTS",
    "SELECT t.cliente_id, t.n FROM (SELECT cliente_id, COUNT(*) AS n FROM pedidos GROUP BY cliente_id) AS t WHERE EXISTS (SELECT 1 FROM clientes c WHERE c.id = t.cliente_id)"),

  // ── PostgreSQL ─────────────────────────────────────────────────────────────
  s("postgres", "standard strings end in a backslash",
    "SELECT 'C:\\'", "SELECT 'a\\b' AS ruta", "SELECT 2"),
  s("postgres", "E-strings take backslash escapes",
    "SELECT E'it\\'s'", "SELECT 2"),
  s("postgres", "casts, arrays and JSON operators",
    "SELECT '1'::int, ARRAY[1,2,3] AS a, datos->'tel', datos->>'nombre', datos #> '{a,b}', datos #>> '{a}', datos - 'x', datos ? 'k' FROM clientes"),
  s("postgres", "dollar-quoted function body",
    "CREATE OR REPLACE FUNCTION total_cliente(p_id int) RETURNS numeric AS $$\nBEGIN\n  RETURN (SELECT COALESCE(SUM(total), 0) FROM pedidos WHERE cliente_id = p_id);\nEND;\n$$ LANGUAGE plpgsql",
    "SELECT total_cliente(1)"),
  s("postgres", "tagged dollar quote with $$ inside",
    "CREATE FUNCTION f() RETURNS text AS $body$ SELECT 'a $$ b; c'::text $body$ LANGUAGE sql",
    "SELECT f()"),
  s("postgres", "SQL-standard function body (BEGIN ATOMIC)",
    "CREATE FUNCTION uno() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END",
    "SELECT uno()"),
  s("postgres", "DO block",
    "DO $$ BEGIN RAISE NOTICE 'hola; mundo'; END $$", "SELECT 2"),
  s("postgres", "transaction BEGIN … END",
    "BEGIN", "UPDATE productos SET stock = 0 WHERE id = 1", "END"),
  s("postgres", "INSERT … ON CONFLICT … RETURNING",
    "INSERT INTO productos (id, nombre, precio, stock) VALUES (1, 'Lápiz', 1.5, 10) ON CONFLICT (id) DO UPDATE SET stock = EXCLUDED.stock RETURNING id, stock"),
  s("postgres", "UPDATE … FROM and DELETE … USING",
    "UPDATE pedidos p SET estado = 'vip' FROM clientes c WHERE c.id = p.cliente_id AND c.ciudad = 'Hermosillo'",
    "DELETE FROM lineas l USING pedidos p WHERE p.id = l.pedido_id AND p.estado = 'cancelado'"),
  s("postgres", "LATERAL, generate_series and FILTER",
    "SELECT c.nombre, u.total FROM clientes c CROSS JOIN LATERAL (SELECT total FROM pedidos p WHERE p.cliente_id = c.id ORDER BY fecha DESC LIMIT 1) u",
    "SELECT g FROM generate_series(1, 5) AS g",
    "SELECT COUNT(*) FILTER (WHERE estado = 'abierto') FROM pedidos"),
  s("postgres", "nested block comments",
    "SELECT 1 /* outer /* inner; */ still a comment; */", "SELECT 2"),
  s("postgres", "quoted identifiers with ; and backslash",
    'SELECT 1 AS "a;b", 2 AS "C:\\"', "SELECT 3"),
  s("postgres", "positional parameters in a prepared statement",
    "PREPARE q (int) AS SELECT * FROM pedidos WHERE cliente_id = $1", "EXECUTE q(1)"),
  s("postgres", "MERGE (PostgreSQL 15+)",
    "MERGE INTO productos p USING (SELECT 1 AS id, 5 AS cantidad) AS s ON p.id = s.id WHEN MATCHED THEN UPDATE SET stock = p.stock + s.cantidad WHEN NOT MATCHED THEN INSERT (id, nombre, stock) VALUES (s.id, 'x', s.cantidad)"),
  s("postgres", "catalogs",
    "SELECT relname FROM pg_catalog.pg_class WHERE relkind = 'r'",
    "SELECT table_name FROM information_schema.tables"),

  // ── SQLite ─────────────────────────────────────────────────────────────────
  s("sqlite", "strings end in a backslash",
    "SELECT 'C:\\'", "SELECT 2"),
  s("sqlite", "bracket, backtick and double-quoted identifiers",
    'SELECT [nombre] AS [a;b], `id` AS `c;d`, "email" AS "e;f" FROM clientes', "SELECT 1"),
  s("sqlite", "trigger with a BEGIN … END body",
    "CREATE TRIGGER pedidos_ai AFTER INSERT ON pedidos BEGIN UPDATE clientes SET creado = datetime('now') WHERE id = NEW.cliente_id; END",
    "SELECT 1"),
  s("sqlite", "UPSERT and RETURNING",
    "INSERT INTO productos (id, nombre, precio, stock) VALUES (1, 'Lápiz', 1.5, 10) ON CONFLICT(id) DO UPDATE SET stock = excluded.stock RETURNING id"),
  s("sqlite", "PRAGMA and sqlite_master",
    "PRAGMA table_info(clientes)", "SELECT name FROM sqlite_master WHERE type = 'table'"),
  s("sqlite", "transaction",
    "BEGIN TRANSACTION", "DELETE FROM pedidos WHERE id = 1", "COMMIT"),

  // ── SQL Server ─────────────────────────────────────────────────────────────
  s("mssql", "strings end in a backslash",
    "SELECT 'C:\\'", "SELECT 2"),
  s("mssql", "bracket identifiers with ; and quotes",
    "SELECT [nombre] AS [it's;x], [id] AS [a]]b] FROM [dbo].[clientes]", "SELECT 1"),
  s("mssql", "temp tables",
    "CREATE TABLE #tmp (id INT)", "INSERT INTO #tmp (id) SELECT id FROM clientes", "SELECT id FROM #tmp WHERE id > 1", "DROP TABLE #tmp"),
  s("mssql", "TOP and OUTPUT",
    "SELECT TOP (5) nombre FROM clientes ORDER BY nombre",
    "UPDATE pedidos SET estado = 'cerrado' OUTPUT inserted.id WHERE id = 1"),
  // SQL Server refuses a MERGE without its terminating `;` (error 10713).
  c("mssql", "MERGE keeps its semicolon",
    `${MERGE_MSSQL};\nSELECT 1;\n-- last\n${MERGE_MSSQL} -- note\n`,
    [`${MERGE_MSSQL};`, "SELECT 1", `-- last\n${MERGE_MSSQL} -- note\n;`]),
  c("mssql", "procedure with BEGIN TRAN, TRY/CATCH and a CASE expression",
    `${CREATE_PROC_MSSQL};\nEXEC dbo.cerrar_pedido @id = 1;`,
    [CREATE_PROC_MSSQL, "EXEC dbo.cerrar_pedido @id = 1"]),
  c("mssql", "GO batch separators",
    "CREATE VIEW v_clientes AS SELECT id, nombre FROM clientes\nGO\nSELECT * FROM v_clientes\ngo\n",
    ["CREATE VIEW v_clientes AS SELECT id, nombre FROM clientes", "SELECT * FROM v_clientes"]),
  s("mssql", "OFFSET … FETCH and variables",
    "DECLARE @n INT = 5", "SELECT nombre FROM clientes ORDER BY id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY"),
  s("mssql", "system catalogs",
    "SELECT name FROM sys.objects WHERE type = 'U'", "SELECT * FROM INFORMATION_SCHEMA.TABLES"),

  // ── Informix ───────────────────────────────────────────────────────────────
  s("informix", "strings end in a backslash",
    "SELECT 'C:\\' FROM systables WHERE tabid = 1", "SELECT 2 FROM systables WHERE tabid = 1"),
  c("informix", "brace comments with quotes and semicolons",
    "SELECT nombre FROM clientes { it's; a comment } WHERE id = 1;\nSELECT 2 FROM systables WHERE tabid = 1;",
    ["SELECT nombre FROM clientes { it's; a comment } WHERE id = 1", "SELECT 2 FROM systables WHERE tabid = 1"]),
  s("informix", "CREATE TABLE with a column named event",
    "CREATE TABLE bitacora (id INTEGER, event CHAR(20), procedure CHAR(10))",
    "SELECT id, event FROM bitacora"),
  s("informix", "SPL procedure without BEGIN",
    "CREATE PROCEDURE sube_stock(p_id INT)\n  UPDATE productos SET stock = stock + 1 WHERE id = p_id;\n  IF p_id > 0 THEN\n    LET p_id = 0;\n  END IF;\nEND PROCEDURE",
    "EXECUTE PROCEDURE sube_stock(1)"),
  s("informix", "FIRST / SKIP",
    "SELECT SKIP 10 FIRST 5 nombre FROM clientes ORDER BY nombre"),
];
