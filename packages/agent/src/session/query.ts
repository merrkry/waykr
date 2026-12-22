// SQLite can spend an unbounded amount of time inside a single synchronous
// step. The parent keeps a small pool of these read-only workers and kills any
// worker that exceeds the query timeout.
import { once } from "node:events";
import { createInterface } from "node:readline";
import { DatabaseSync, constants } from "node:sqlite";
import { Schema } from "effect";
import { queryRequest } from "./history.js";

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(queryRequest));
const tables = new Set([
  "sessions",
  "events",
  "messages",
  "events_fts",
  "events_fts_data",
  "events_fts_idx",
  "events_fts_docsize",
  "events_fts_config",
  "events_fts_content",
  "json_each",
  "json_tree",
]);
const allowed = new Set<number>([
  constants.SQLITE_SELECT,
  constants.SQLITE_RECURSIVE,
  constants.SQLITE_FUNCTION,
]);

const path = process.argv[2];
if (!path) {
  process.exit(1);
}

process.stdout.on("error", () => {
  process.exit(0);
});

const db = new DatabaseSync(path, {
  readOnly: true,
  limits: { length: 16 * 1024 * 1024, sqlLength: 65_536, column: 256 },
});

let inSelect = false;
try {
  db.exec("PRAGMA busy_timeout=1000; PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
  // Initialize JSON virtual tables before restricting access to the schema.
  db.prepare("SELECT * FROM json_each('[]'), json_tree('[]')");
  db.setAuthorizer((action, arg1, arg2) => {
    if (action === constants.SQLITE_SELECT) {
      inSelect = true;
      return constants.SQLITE_OK;
    }
    if (allowed.has(action)) {
      return constants.SQLITE_OK;
    }
    if (action === constants.SQLITE_READ && arg1 !== null && tables.has(arg1)) {
      return constants.SQLITE_OK;
    }
    // FTS5 checks main.data_version internally while preparing a SELECT.
    if (
      action === constants.SQLITE_PRAGMA &&
      inSelect &&
      arg1 === "data_version" &&
      arg2 === null
    ) {
      return constants.SQLITE_OK;
    }
    return constants.SQLITE_DENY;
  });

  function run(line: string) {
    inSelect = false;
    const { sql, params } = decode(line);
    const stmt = db.prepare(sql);
    if (sql.slice(stmt.sourceSQL.length).trim()) {
      throw new Error("Expected one statement");
    }
    let bytes = 2;
    const rows: Array<string> = [];
    for (const row of stmt.iterate(...params)) {
      const encoded = JSON.stringify(row, (_, value: unknown) => {
        if (ArrayBuffer.isView(value) || (typeof value === "number" && !Number.isFinite(value))) {
          throw new Error("Use JSON-compatible SQL values");
        }
        return value;
      });
      bytes += Buffer.byteLength(encoded) + 1;
      if (bytes > 1024 * 1024) {
        throw new Error("History query exceeds 1 MiB. Limit rows or select fewer columns.");
      }
      rows.push(encoded);
    }
    return "[" + rows.join(",") + "]";
  }

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line) {
      continue;
    }
    let response: string;
    try {
      response = run(line);
    } catch (error) {
      response = JSON.stringify(error instanceof Error ? error.message : String(error));
    }
    if (!process.stdout.write(response + "\n")) {
      await once(process.stdout, "drain");
    }
  }
} finally {
  db.close();
}
