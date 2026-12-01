import * as fs from "fs";
import * as path from "path";
import { pool } from "./db";

/** Run every backend/migrations/*.sql in filename order. Idempotent: each migration uses IF NOT EXISTS. */
export async function runMigrations(): Promise<void> {
  const dir = path.join(__dirname, "..", "migrations");
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    // eslint-disable-next-line no-console
    console.log(`[migrate] applying ${file}`);
    await pool.query(sql);
  }
  // eslint-disable-next-line no-console
  console.log("[migrate] done");
}

if (require.main === module) {
  runMigrations()
    .then(() => pool.end())
    .then(() => process.exit(0))
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[migrate] failed:", (err as Error).message);
      pool.end().finally(() => process.exit(1));
    });
}
