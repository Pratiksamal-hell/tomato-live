import { Pool } from "pg";

export function database(value: string) {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname.endsWith(".neon.tech")) {
    throw new Error("Expected a Neon PostgreSQL URL");
  }
  const pool = new Pool({
    host: url.hostname, port: 5432, user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), database: decodeURIComponent(url.pathname.slice(1)),
    ssl: {rejectUnauthorized: true}, enableChannelBinding: true,
    max: 5, idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000, query_timeout: 15000
  });
  pool.on("error", () => console.warn("Idle database connection closed"));
  return pool;
}

export async function redisCommand(endpoint: string, token: string, command: (string|number)[]) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".upstash.io") || !token) {
    throw new Error("Expected Upstash REST credentials");
  }
  const response = await fetch(url.origin, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: {authorization: "Bearer " + token, "content-type": "application/json"},
    body: JSON.stringify(command)
  });
  if (!response.ok) throw new Error("Redis request failed");
  const body = await response.json() as {result?: unknown, error?: string};
  if (body.error) throw new Error("Redis command failed");
  return body.result;
}

export function storage(env: NodeJS.ProcessEnv) {
  const db = env.DATABASE_URL ? database(env.DATABASE_URL) : undefined;
  return {
    db,
    async postgres() {
      if (!db) return false;
      const res = await db.query("SELECT 1 FROM schema_migrations WHERE name='001_core.sql'");
      return res.rowCount === 1;
    },
    async redis() {
      const {UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: token} = env;
      return Boolean(url && token && await redisCommand(url, token, ["PING"]) === "PONG");
    },
    async close() { await db?.end(); }
  };
}
