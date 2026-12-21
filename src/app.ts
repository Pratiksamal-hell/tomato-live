import Fastify, { LogController } from "fastify";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { randomUUID } from "node:crypto";

export async function buildApp(logging = false) {
  const app = Fastify({
    logger: logging,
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
      info: {
        title: "Tomato Live",
        version: "0.1.0",
        description: "Phase 2 · Service health only. Order dispatch and tracking are planned."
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
  return app;
}
