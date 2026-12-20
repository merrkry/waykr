import { DatabaseSync } from "node:sqlite";
import { Predicate } from "effect";

// The OS releases the exclusive transaction on process exit. Never unlink
// the sidecar: another process could already have opened the original inode.
export function tryLock(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    if (Predicate.hasProperty(error, "errcode") && error.errcode === 5) {
      // SQLITE_BUSY
      return undefined;
    }
    throw error;
  }
}
