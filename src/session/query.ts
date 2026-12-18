// SQLite can spend an unbounded amount of time inside a single synchronous
// step. The parent runs this reader in a disposable process for each query.
import { DatabaseSync, constants } from "node:sqlite";
import { readFileSync } from "node:fs";
import { Schema } from "effect";

const request = Schema.Struct({
  path: Schema.String,
  sql: Schema.String,
  params: Schema.Array(Schema.Union([Schema.Null, Schema.String, Schema.Finite])),
});
const tables = new Set(["sessions", "events", "json_each", "json_tree"]);
const allowed = new Set<number>([
  constants.SQLITE_SELECT,
  constants.SQLITE_RECURSIVE,
  constants.SQLITE_FUNCTION,
]);

function query() {
  const { path, sql, params } = Schema.decodeUnknownSync(Schema.fromJsonString(request))(
    readFileSync(0, "utf8"),
  );
  const db = new DatabaseSync(path, {
    readOnly: true,
    limits: { length: 16 * 1024 * 1024, sqlLength: 65_536, column: 256 },
  });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    // Initialize JSON virtual tables before restricting access to the schema.
    db.prepare("SELECT * FROM json_each('[]'), json_tree('[]')");
    db.setAuthorizer((action, table) =>
      allowed.has(action) ||
      (action === constants.SQLITE_READ && table !== null && tables.has(table))
        ? constants.SQLITE_OK
        : constants.SQLITE_DENY,
    );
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
  } finally {
    db.close();
  }
}

try {
  process.stdout.write(query());
} catch (error) {
  process.stdout.write(JSON.stringify(error instanceof Error ? error.message : String(error)));
}
