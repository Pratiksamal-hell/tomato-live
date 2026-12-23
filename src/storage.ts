import { Pool } from "pg";

export function database(value: string, max = 14) {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname.endsWith(".neon.tech")) {
    throw new Error("Expected a Neon PostgreSQL URL");
  }
  const pool = new Pool({
    host: url.hostname, port: 5432, user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), database: decodeURIComponent(url.pathname.slice(1)),
    ssl: {rejectUnauthorized: true}, enableChannelBinding: true,
    max, idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000, query_timeout: 15000
  });
  pool.on("error", () => console.warn("Idle database connection closed"));
  return pool;
}

class RedisFailure extends Error {}

function clean(value: string) {
  const v = value.trim();
  if (v.length >= 2 && (v.startsWith('"') || v.startsWith("'")) && v.at(-1) === v[0]) {
    return v.slice(1,-1).trim();
  }
  return v;
}

function reason(error: unknown) {
  if (error instanceof RedisFailure) return error.message;
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "TIMEOUT";
    if (error instanceof SyntaxError) return "INVALID_RESPONSE";
    const code = (error.cause as {code?:string} | undefined)?.code;
    if (code && ["ENOTFOUND","EAI_AGAIN","ETIMEDOUT","ECONNRESET","ECONNREFUSED",
      "UND_ERR_CONNECT_TIMEOUT","ERR_TLS_CERT_ALTNAME_INVALID","CERT_HAS_EXPIRED",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE","ENETUNREACH"].includes(code)) return code;
  }
  return "REQUEST_FAILED";
}

export async function redisCommand(endpoint: string, token: string, command: (string|number)[]) {
  endpoint = clean(endpoint);
  token = clean(token);
  if (!endpoint) throw new RedisFailure("MISSING_URL");
  if (!token) throw new RedisFailure("MISSING_TOKEN");
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new RedisFailure("INVALID_URL"); }
  if (url.protocol !== "https:" || !url.hostname.endsWith(".upstash.io") ||
      url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new RedisFailure("INVALID_URL");
  }
  if (/\s/.test(token) || token.startsWith("UPSTASH_")) throw new RedisFailure("INVALID_TOKEN_FORMAT");
  const response = await fetch(url.origin, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: {authorization: "Bearer " + token, "content-type": "application/json"},
    body: JSON.stringify(command)
  });
  if (!response.ok) throw new RedisFailure("HTTP_" + response.status);
  const body = await response.json() as {result?: unknown, error?: string};
  if (body.error) {
    if (/WRONGPASS|NOAUTH/i.test(body.error)) throw new RedisFailure("AUTH_FAILED");
    if (/quota|limit exceeded/i.test(body.error)) throw new RedisFailure("QUOTA");
    throw new RedisFailure("COMMAND_FAILED");
  }
  return body.result;
}

export function storage(env: NodeJS.ProcessEnv) {
  const db = env.DATABASE_URL ? database(env.DATABASE_URL, 13) : undefined;
  // The first position update opens this connection. Order writes cannot occupy it.
  const gpsDb = env.DATABASE_URL ? database(env.DATABASE_URL, 1) : undefined;
  return {
    db, gpsDb,
    async postgres() {
      if (!db) return false;
      const res = await db.query("SELECT 1 FROM schema_migrations WHERE name='001_core.sql'");
      return res.rowCount === 1;
    },
    async redis() {
      const {UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: token} = env;
      try {
        const result = await redisCommand(url ?? "", token ?? "", ["PING"]);
        if (result !== "PONG") throw new RedisFailure("UNEXPECTED_PING");
        return true;
      } catch (error) {
        // Never log the underlying exception, response body, headers or environment.
        console.warn("[redis-ready]", reason(error));
        return false;
      }
    },
    async close() { await Promise.all([db?.end(), gpsDb?.end()]); }
  };
}
