"""Run the valid-SQL corpus against real engines (M15 #702/#705).

frontend/tests/fixtures/validSqlCorpus.ts holds SQL that must run as written.
The frontend tests check how Squaero splits it; this checks the other half:
that every statement, exactly as Squaero would send it (one call each, from
the export written by tests/utils/validSqlCorpus.export.test.ts), is accepted
by the engine. A failure here means the corpus claims something invalid —
or that Squaero sends something its engine rejects.

Usage: python run_corpus.py <corpus.json> <engine>...
Engines: sqlite, mysql, mariadb, postgres, mssql. Connection settings come
from the environment (defaults match the CI services):
  MYSQL_HOST/MYSQL_PORT, MARIADB_HOST/MARIADB_PORT, PG_HOST/PG_PORT,
  MSSQL_HOST/MSSQL_PORT, and CORPUS_PASSWORD (MSSQL: MSSQL_PASSWORD).
"""
import json
import os
import sqlite3
import sys

PASSWORD = os.environ.get("CORPUS_PASSWORD", "corpus")
MSSQL_PASSWORD = os.environ.get("MSSQL_PASSWORD", "Corpus_12345")

SETUP = [
    "CREATE TABLE clientes (id INT PRIMARY KEY, nombre VARCHAR(50), email VARCHAR(50), "
    "ciudad VARCHAR(50), creado {ts} NULL, datos {json})",
    "CREATE TABLE pedidos (id INT PRIMARY KEY, cliente_id INT, total DECIMAL(10,2), estado VARCHAR(20), fecha DATE)",
    "CREATE TABLE lineas (id INT PRIMARY KEY, pedido_id INT, producto_id INT, cantidad INT, precio DECIMAL(10,2))",
    "CREATE TABLE productos (id INT PRIMARY KEY, nombre VARCHAR(50), precio DECIMAL(10,2), stock INT)",
    "INSERT INTO clientes (id, nombre, ciudad, datos) VALUES "
    "(1, 'Ana', 'Hermosillo', '{\"a\": 1, \"b\": [1], \"tel\": \"1\", \"nombre\": \"x\"}')",
    "INSERT INTO pedidos VALUES (1, 1, 10, 'abierto', '2026-01-01')",
]
TYPES = {
    "sqlite": ("TEXT", "TIMESTAMP"),
    "mysql": ("JSON", "TIMESTAMP"),
    "mariadb": ("JSON", "TIMESTAMP"),
    "postgres": ("JSONB", "TIMESTAMP"),
    "mssql": ("NVARCHAR(200)", "DATETIME2"),
}
# Corpus engines each server runs: MariaDB also runs the MySQL cases it shares.
CASES_FOR = {"mariadb": {"mariadb"}}


def connect(engine, db):
    """A fresh database `db` on `engine`, and a connection to it."""
    if engine == "sqlite":
        return sqlite3.connect(":memory:", isolation_level=None)
    if engine in ("mysql", "mariadb"):
        import pymysql

        prefix = engine.upper()
        conn = pymysql.connect(
            host=os.environ.get(f"{prefix}_HOST", "127.0.0.1"),
            port=int(os.environ.get(f"{prefix}_PORT", "3306")),
            user="root",
            password=PASSWORD,
            autocommit=True,
        )
        cur = conn.cursor()
        cur.execute(f"DROP DATABASE IF EXISTS {db}")
        cur.execute(f"CREATE DATABASE {db}")
        cur.execute(f"USE {db}")
        return conn
    if engine == "postgres":
        import psycopg

        dsn = (f"host={os.environ.get('PG_HOST', '127.0.0.1')} port={os.environ.get('PG_PORT', '5432')} "
               f"user=postgres password={PASSWORD}")
        with psycopg.connect(dsn, autocommit=True) as admin:
            admin.execute(f"DROP DATABASE IF EXISTS {db}")
            admin.execute(f"CREATE DATABASE {db}")
        return psycopg.connect(f"{dsn} dbname={db}", autocommit=True)
    if engine == "mssql":
        import pymssql

        host = os.environ.get("MSSQL_HOST", "127.0.0.1")
        port = os.environ.get("MSSQL_PORT", "1433")
        admin = pymssql.connect(server=host, port=port, user="sa", password=MSSQL_PASSWORD, autocommit=True)
        admin.cursor().execute(f"IF DB_ID('{db}') IS NOT NULL DROP DATABASE {db}; CREATE DATABASE {db}")
        admin.close()
        return pymssql.connect(server=host, port=port, user="sa", password=MSSQL_PASSWORD, database=db,
                               autocommit=True)
    raise SystemExit(f"unknown engine {engine}")


def run(engine, conn, sql):
    """One statement, one call — the simple query protocol on PostgreSQL, as the driver."""
    if engine == "postgres":
        res = conn.pgconn.exec_(sql.encode())
        if res.error_message:
            raise RuntimeError(res.error_message.decode())
        return
    cur = conn.cursor()
    cur.execute(sql)
    try:
        cur.fetchall()
    except Exception:  # noqa: BLE001 — a statement with no result set
        pass


def main():
    corpus = json.load(open(sys.argv[1], encoding="utf-8"))
    failures = 0
    for engine in sys.argv[2:]:
        wanted = CASES_FOR.get(engine, {engine})
        cases = [c for c in corpus if c["engine"] in wanted]
        json_type, ts_type = TYPES[engine]
        for i, case in enumerate(cases):
            conn = connect(engine, f"corpus{i}")
            for stmt in SETUP:
                run(engine, conn, stmt.replace("{json}", json_type).replace("{ts}", ts_type))
            for stmt in case["statements"]:
                try:
                    run(engine, conn, stmt)
                except Exception as e:  # noqa: BLE001
                    failures += 1
                    print(f"FAIL [{engine}] {case['name']}\n  sql: {stmt[:200]!r}\n  err: {str(e)[:400]}")
            conn.close()
        print(f"{engine}: {len(cases)} cases")
    if failures:
        raise SystemExit(f"{failures} statement(s) rejected")


if __name__ == "__main__":
    main()
