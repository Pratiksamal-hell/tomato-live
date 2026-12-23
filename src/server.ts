import {Dispatcher} from "./dispatch.js";
import {RedisLocations} from "./location.js";
import { transactions } from "./orders.js";
import { storage, redisCommand } from "./storage.js";
import { buildApp } from "./app.js";
import { readConfig } from "./config.js";

async function start() {
  const config = readConfig(process.env);
  const services = storage(process.env);
  const locations=new RedisLocations(args=>redisCommand(process.env.UPSTASH_REDIS_REST_URL??"",
    process.env.UPSTASH_REDIS_REST_TOKEN??"",args));
  const app = await buildApp(true, services, {
    ...(services.db ? {transaction:transactions(services.db),
      dispatch:new Dispatcher(services.db,transactions(services.db),locations)} : {}), paymentSecret:process.env.PAYMENT_WEBHOOK_SECRET ?? "",
    db: services.db, gpsDb: services.gpsDb, secret: process.env.JWT_SECRET ?? "", enabled: process.env.EVAL_ENABLED === "true"
  });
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
  console.error("Startup failed. Check PORT, HOST, DATABASE_URL and JWT_SECRET.");
  process.exitCode = 1;
});
