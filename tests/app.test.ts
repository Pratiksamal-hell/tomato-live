import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { readConfig } from "../src/config.js";

const app = await buildApp();
app.get("/test-failure", { schema: { hide: true } }, async () => {
  throw new Error("private database detail");
});
afterAll(async () => { await app.close(); });

describe("Tomato Live API", () => {
  it("reports liveness without cloud credentials", async () => {
    const res = await app.inject("/health");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ service: "tomato-live", status: "ok" });
    expect(res.headers["cache-control"]).toBe("no-store");
  });
  it("opens API docs from the public root", async () => {
    const res = await app.inject("/");
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/docs/");
  });
  it("serves the docs UI and an accurate OpenAPI contract", async () => {
    const docs = await app.inject("/docs");
    expect(docs.statusCode).toBe(200);
    expect(docs.body).toContain("swagger-ui");
    const spec = (await app.inject("/docs/json")).json();
    expect(spec.info.title).toBe("Tomato Live");
    expect(spec.paths["/health"].get.responses["200"]).toBeDefined();
    expect(spec.paths["/test-failure"]).toBeUndefined();
  });
  it("keeps every required evaluator endpoint and its authorization contract", async () => {
    const spec = (await app.inject("/docs/json")).json();
    const secured = [
      ["post", "/api/orders"],
      ["post", "/api/orders/{id}/status"],
      ["post", "/api/riders/{id}/location"],
      ["post", "/api/riders/{id}/offers/{offerId}/accept"],
      ["get", "/api/orders/{id}"],
      ["get", "/api/orders/{id}/track"],
      ["get", "/api/riders/{id}/offers"],
      ["post", "/api/support/ask"]
    ] as const;
    for (const [method, path] of secured) {
      expect(spec.paths[path]?.[method]?.security, path).toEqual([{ bearerAuth: [] }]);
    }
    expect(spec.paths["/api/eval/actors"]?.post).toBeDefined();
    expect(spec.paths["/api/payments/webhook"]?.post).toBeDefined();
    expect(spec.components.securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer" });
    expect(spec.paths["/api/orders"].post.parameters).toContainEqual(
      expect.objectContaining({ in: "header", name: "idempotency-key", required: true })
    );
    // Missing payment signatures must reach the handler and return a documented 401,
    // so the header is described here rather than made an AJV-required field.
    expect(spec.paths["/api/payments/webhook"].post.parameters).toContainEqual(
      expect.objectContaining({ in: "header", name: "x-signature" })
    );
    expect(spec.paths["/api/orders/{id}/track"].get.responses["200"].content["text/event-stream"]).toBeDefined();
  });
  it("publishes the evaluator actor, order and offer response fields", async () => {
    const spec = (await app.inject("/docs/json")).json();
    const asJson = (response: any) => response.content["application/json"].schema;
    const actor = spec.paths["/api/eval/actors"].post;
    const input = actor.requestBody.content["application/json"].schema;
    expect(input.required).toEqual(expect.arrayContaining(["riders", "restaurants", "customers", "near"]));
    expect(input.properties.rider_capacity.type).toBe("integer");
    expect(input.properties.near.required).toEqual(expect.arrayContaining(["lat", "lng"]));
    const result = asJson(actor.responses["200"]);
    expect(result.required).toEqual(expect.arrayContaining(["riders", "restaurants", "customers"]));
    for (const group of ["customers", "restaurants", "riders"]) {
      const fields = result.properties[group].items;
      expect(fields.required).toEqual(expect.arrayContaining(group === "riders" ? ["id", "token", "capacity"] : ["id", "token"]));
    }
    for (const response of [
      spec.paths["/api/orders"].post.responses["201"],
      spec.paths["/api/orders/{id}"].get.responses["200"]
    ]) {
      expect(asJson(response).properties).toMatchObject({
        id: { type: "string" }, status: { type: "string" }, total: { type: "number" }
      });
    }
    const offer = asJson(spec.paths["/api/riders/{id}/offers"].get.responses["200"]);
    expect(offer.properties.offers.items.properties).toMatchObject({
      offer_id: { type: "string" }, order_id: { type: "string" }
    });
  });
  it("gives a traceable error for missing routes", async () => {
    const res = await app.inject("/missing");
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
    expect(res.json().error.request_id).toBe(res.headers["x-request-id"]);
  });
  it("does not expose exception details", async () => {
    const res = await app.inject("/test-failure");
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe("INTERNAL_ERROR");
    expect(res.body).not.toContain("private database detail");
  });
});
describe("environment", () => {
  it("defaults to loopback for local use", () => {
    expect(readConfig({})).toEqual({ host: "127.0.0.1", port: 3000 });
  });
  it("binds the platform port on Render", () => {
    expect(readConfig({RENDER:"true", PORT:"10000"})).toEqual({host:"0.0.0.0",port:10000});
  });
  it.each(["0", "-1", "65536", "3000oops"])("rejects invalid port %s", PORT => {
    expect(() => readConfig({PORT})).toThrow("PORT");
  });
});
