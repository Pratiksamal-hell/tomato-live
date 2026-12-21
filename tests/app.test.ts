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
