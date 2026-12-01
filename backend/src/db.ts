import { Pool } from "pg";
import { config } from "./env";

function needsSsl(url: string): boolean {
  if (process.env.DATABASE_SSL === "true") return true;
  try {
    const u = new URL(url);
    if (u.searchParams.get("sslmode") === "require") return true;
  } catch {
    /* ignore malformed URL; pool will surface the real error */
  }
  return false;
}

const sslOptions = needsSsl(config.databaseUrl)
  ? { ssl: { rejectUnauthorized: false } }
  : {};

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10, ...sslOptions });

export async function closeDb(): Promise<void> {
  await pool.end();
}
