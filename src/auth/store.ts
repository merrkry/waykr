import { randomUUID } from "node:crypto";
import { lstat, mkdir, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { AuthError } from "@waykr/client/contract";
import { Predicate, Schema } from "effect";
import { tryLock } from "../lock.js";

const Tokens = Schema.Struct({
  access: Schema.NonEmptyString,
  refresh: Schema.NonEmptyString,
  idToken: Schema.NonEmptyString,
  expiresAt: Schema.Int,
  scopes: Schema.Array(Schema.NonEmptyString),
});
export type Tokens = typeof Tokens.Type;

const Registration = Schema.Struct({
  id: Schema.Int,
  clientId: Schema.NonEmptyString,
  subject: Schema.NullOr(Schema.NonEmptyString),
  email: Schema.NullOr(Schema.String),
  tokens: Schema.NullOr(Schema.fromJsonString(Tokens)),
});
const decode = Schema.decodeUnknownSync(Registration);

export interface Account {
  id: number;
  email: string | null;
  active: boolean;
  signedIn: boolean;
}

export interface Identity {
  subject: string;
  email?: string;
}

export interface RegistrationAccess {
  readonly record: typeof Registration.Type;
  signIn: (identity: Identity, tokens: Tokens) => void;
  rotate: (tokens: Tokens) => void;
  clear: () => void;
}

async function checkPrivate(path: string, directory: boolean) {
  const stat = await lstat(path);
  const expected = directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
  if (!expected || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))) {
    throw new AuthError("ChatGPT credential storage must be private and owned by the current user");
  }
}

async function lock(path: string, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(30_000);
  const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (;;) {
    cancel.throwIfAborted();
    const held = tryLock(path);
    if (held) {
      return held;
    }
    await setTimeout(25, undefined, { signal: cancel });
  }
}

// Keep credentials outside history.db and its execution-facing query API.
// One record per issued client ID, including pending and signed-out accounts.
export async function openCredentials(dataDir: string) {
  if (!dataDir) {
    throw new AuthError("A data directory is required to store credentials");
  }
  const dir = resolve(dataDir, "credentials");
  const file = join(dir, "chatgpt.db");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await checkPrivate(dir, true);
  try {
    await (await open(file, "wx", 0o600)).close();
  } catch (error) {
    if (!Predicate.hasProperty(error, "code") || error.code !== "EEXIST") {
      throw error;
    }
  }
  await checkPrivate(file, false);
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA busy_timeout = 1000;
      PRAGMA trusted_schema = OFF;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY, client_id TEXT UNIQUE NOT NULL,
        subject TEXT, email TEXT, tokens TEXT,
        CHECK(tokens IS NULL OR subject IS NOT NULL)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS installation (
        id INTEGER PRIMARY KEY CHECK(id=1), host_id TEXT NOT NULL, active INTEGER REFERENCES accounts(id)
      ) STRICT;
    `);
    db.prepare("INSERT OR IGNORE INTO installation VALUES(1, ?, NULL)").run(
      "urn:uuid:" + randomUUID(),
    );
    const hostId = db.prepare("SELECT host_id FROM installation").get()?.host_id;
    if (typeof hostId !== "string") {
      throw new AuthError("Missing ChatGPT host identity");
    }
    return {
      hostId,
      [Symbol.dispose]: () => db.close(),
      accounts(): Array<Account> {
        return db
          .prepare(`
          SELECT accounts.id, email, tokens IS NOT NULL AS signedIn, accounts.id IS active AS selected
          FROM accounts, installation ORDER BY accounts.id
        `)
          .all()
          .map((row) => ({
            id: Number(row.id),
            email: typeof row.email === "string" ? row.email : null,
            active: row.selected === 1,
            signedIn: row.signedIn === 1,
          }));
      },
      register(clientId: string) {
        if (!clientId || /[\s\p{Cc}]/u.test(clientId) || clientId === "dynamic_agent_client") {
          throw new AuthError("Missing issued ChatGPT client ID");
        }
        const inserted = db
          .prepare("INSERT OR IGNORE INTO accounts(client_id) VALUES (?)")
          .run(clientId);
        if (!inserted.changes) {
          throw new AuthError("ChatGPT client already registered");
        }
        return Number(inserted.lastInsertRowid);
      },
      async withAccount<A>(
        id: number,
        operation: (account: RegistrationAccess) => Promise<A>,
        signal?: AbortSignal,
      ) {
        if (!Number.isSafeInteger(id) || !db.prepare("SELECT 1 FROM accounts WHERE id=?").get(id)) {
          throw new AuthError("Unknown ChatGPT account");
        }
        // Serialize rotating refresh tokens across processes. Hold no database
        // transaction during network I/O, so other accounts remain available.
        using _held = await lock(join(dir, `chatgpt-${id}.lock`), signal);
        let record: typeof Registration.Type;
        try {
          record = decode(
            db
              .prepare(
                "SELECT id, client_id AS clientId, subject, email, tokens FROM accounts WHERE id=?",
              )
              .get(id),
          );
        } catch {
          throw new AuthError("Invalid ChatGPT credential record");
        }
        return await operation({
          get record() {
            return record;
          },
          signIn(identity, tokens) {
            if (
              !identity.subject ||
              (record.subject !== null && identity.subject !== record.subject)
            ) {
              throw new AuthError("ChatGPT sign-in returned a different account");
            }
            db.exec("BEGIN IMMEDIATE");
            try {
              db.prepare("UPDATE accounts SET subject=?,email=?,tokens=? WHERE id=?").run(
                identity.subject,
                identity.email ?? null,
                JSON.stringify(tokens),
                id,
              );
              db.prepare("UPDATE installation SET active=?").run(id);
              db.exec("COMMIT");
              record = { ...record, ...identity, email: identity.email ?? null, tokens };
            } catch (error) {
              db.exec("ROLLBACK");
              throw error;
            }
          },
          rotate(tokens) {
            db.prepare("UPDATE accounts SET tokens=? WHERE id=?").run(JSON.stringify(tokens), id);
            record = { ...record, tokens };
          },
          clear() {
            db.prepare("UPDATE accounts SET tokens=NULL WHERE id=?").run(id);
            record = { ...record, tokens: null };
          },
        });
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
