import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";

type Query = (sql: string, params?: string[]) => Promise<{rows: {checksum?: string}[]}>;
export async function migrate(query: Query) {
  const folder = new URL("../migrations/", import.meta.url);
  const names = (await readdir(folder)).filter(n => /^\d+_.*\.sql$/.test(n)).sort();
  if (!names.includes("001_core.sql")) throw new Error("Missing migration");
  const applied: string[] = [];
  await query("BEGIN");
  try {
    await query("SET LOCAL lock_timeout='8s'");
    await query("SELECT pg_advisory_xact_lock(4270211)");
    await query("CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz DEFAULT clock_timestamp())");
    for (const name of names) {
      const sql = (await readFile(new URL(name, folder), "utf8")).replace(/\r\n/g, "\n");
      const hash = createHash("sha256").update(sql).digest("hex");
      const previous = (await query("SELECT checksum FROM schema_migrations WHERE name=$1",[name])).rows[0];
      if (previous) {
        if (previous.checksum !== hash) throw new Error("Applied migration changed");
        continue;
      }
      await query(sql);
      await query("INSERT INTO schema_migrations(name,checksum) VALUES ($1,$2)", [name,hash]);
      applied.push(name);
    }
    await query("COMMIT");
    return applied;
  } catch (error) {
    await query("ROLLBACK").catch(() => {});
    throw error;
  }
}
