import {afterEach, expect, it, vi} from "vitest";
import {storage} from "../src/storage.js";
import {buildApp} from "../src/app.js";

const env = {UPSTASH_REDIS_REST_URL:' "https://example.upstash.io" ', UPSTASH_REDIS_REST_TOKEN:" 'fake-secret' "};
afterEach(()=>{vi.unstubAllGlobals(); vi.restoreAllMocks();});

it("normalizes surrounding quotes and spaces in Render settings",async()=>{
  const fetch = vi.fn(async()=>Response.json({result:"PONG"}));
  vi.stubGlobal("fetch",fetch);
  expect(await storage(env).redis()).toBe(true);
  expect(fetch).toHaveBeenCalledWith("https://example.upstash.io",expect.objectContaining({
    headers:expect.objectContaining({authorization:"Bearer fake-secret"})
  }));
});
it.each([401,403,429,500])("logs only HTTP status %i and keeps the API generic",async status=>{
  const log=vi.spyOn(console,"warn").mockImplementation(()=>{});
  vi.stubGlobal("fetch",async()=>new Response("fake-secret",{status}));
  const app=await buildApp(false,storage(env));
  try {
    const r=await app.inject("/ready");
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({status:"unavailable",postgres:false,redis:false});
    expect(log.mock.calls).toEqual([["[redis-ready]","HTTP_"+status]]);
  } finally {await app.close();}
});
it("reports missing configuration and DNS failures without raw exceptions",async()=>{
  const log=vi.spyOn(console,"warn").mockImplementation(()=>{});
  vi.stubGlobal("fetch",async()=>{throw new Error("fake-secret",{cause:{code:"ENOTFOUND"}});});
  for(const vars of [{},{...env,UPSTASH_REDIS_REST_TOKEN:""},env]) expect(await storage(vars).redis()).toBe(false);
  expect(log.mock.calls.map(x=>x[1])).toEqual(["MISSING_URL","MISSING_TOKEN","ENOTFOUND"]);
});
