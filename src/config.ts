export function readConfig(env: NodeJS.ProcessEnv) {
  const port = env.PORT ?? "3000";
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error("PORT must be an integer from 1 to 65535");
  }
  const host = env.HOST?.trim() || (env.RENDER === "true" ? "0.0.0.0" : "127.0.0.1");
  return { host, port: Number(port) };
}
