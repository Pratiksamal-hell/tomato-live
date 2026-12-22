import {registerSupport} from "./support.js";
import {registerTracking} from "./tracking.js";
import {registerRiders} from "./riders.js";
import { registerOrders, OrderError } from "./orders.js";
import { registerAuth, type AuthOptions } from "./auth.js";
import Fastify, { LogController } from "fastify";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { randomUUID } from "node:crypto";

export async function buildApp(logging = false, checks?: {postgres(): Promise<boolean>, redis(): Promise<boolean>, close(): Promise<void>}, auth?: AuthOptions) {
  const app = Fastify({
    logger: logging,
    ajv: {customOptions: {coerceTypes: false}},
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => randomUUID(),
    bodyLimit: 256 * 1024
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send({
      error: { code: "NOT_FOUND", message: "Route not found.", request_id: request.id }
    });
  });

  app.setErrorHandler((err, request, reply) => {
    if(err instanceof OrderError) return reply.code(err.statusCode).send({error:{code:err.message,message:err.message.replaceAll("_"," "),request_id:request.id}});
    const status = err instanceof Error && "statusCode" in err &&
      typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500
      ? err.statusCode : 500;
    const internal = status === 500;
    if (internal) request.log.error({ status }, "Request failed");
    return reply.code(status).send({
      error: {
        code: internal ? "INTERNAL_ERROR" : "REQUEST_REJECTED",
        message: internal ? "Internal server error." : "Request rejected.",
        request_id: request.id
      }
    });
  });

  await app.register(swagger, {
    openapi: {
      components: {securitySchemes: {bearerAuth: {type:"http",scheme:"bearer",bearerFormat:"JWT"}}},
      info: {
        title: "Tomato Live",
        version: "0.8.2",
        description: "Orders, payments, rider dispatch live tracking, order support and shared rider routes."
      }
    }
  });
  await app.register(swaggerUi, {
    routePrefix: "/docs",
    uiConfig: { docExpansion: "list" }
  });

  app.get("/", { schema: { hide: true } }, async (_, reply) => reply.redirect("/docs/"));
  app.get("/health", {
    schema: {
      tags: ["Service"],
      summary: "Check that the API process responds",
      description: "Liveness only. Does not call PostgreSQL, Redis or Gemini.",
      response: {
        200: {
          type: "object",
          additionalProperties: false,
          required: ["service", "status"],
          properties: {
            service: { type: "string", enum: ["tomato-live"] },
            status: { type: "string", enum: ["ok"] }
          }
        }
      }
    }
  }, async (_, reply) => {
    reply.header("cache-control", "no-store");
    return { service: "tomato-live", status: "ok" };
  });
  const readiness = {
    type: "object", required: ["status","postgres","redis"],
    properties: {status: {type:"string"}, postgres:{type:"boolean"}, redis:{type:"boolean"}}
  };
  if (checks) app.addHook("onClose", async () => checks.close());
  let cached: Promise<{postgres:boolean,redis:boolean}> | undefined;
  let until = 0;
  app.get("/ready", {schema: {
    tags:["Service"], summary:"Check migrated PostgreSQL and Redis PING (cached for 15 seconds)",
    response:{200:readiness,503:readiness}
  }}, async (_, reply) => {
    if (!cached || Date.now() >= until) {
      until = Date.now()+15000;
      cached = Promise.all([checks?.postgres().catch(()=>false), checks?.redis().catch(()=>false)])
        .then(([postgres,redis])=>({postgres:!!postgres,redis:!!redis}));
    }
    const result = await cached;
    const ok = result.postgres && result.redis;
    reply.header("cache-control","no-store").code(ok ? 200 : 503);
    return {status:ok ? "ready" : "unavailable", ...result};
  });
  const authorize = registerAuth(app, auth);
  registerTracking(app,authorize,auth);
  registerSupport(app,authorize,auth);
  registerOrders(app, authorize, auth);
  const worker=auth?.dispatch;
  registerRiders(app,authorize,worker);
  if(worker){
    app.addHook("onReady",async()=>worker.start());
    app.addHook("onClose",async()=>worker.stop());
  }
  return app;
}
