import { storage } from "./storage.js";
import { buildApp } from "./app.js";
import { readConfig } from "./config.js";

async function start() {
  const config = readConfig(process.env);
  const app = await buildApp(true, storage(process.env));
  await app.listen(config);

  async function shutdown() {
    try {
      await app.close();
    } catch {
      app.log.error("Shutdown failed");
      process.exitCode = 1;
    }
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

start().catch((error: unknown) => {
  console.error("Startup failed. Check PORT, HOST and DATABASE_URL.");
  process.exitCode = 1;
});
