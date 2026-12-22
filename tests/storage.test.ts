import { expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { migrate } from "../src/schema.js";
import { buildApp } from "../src/app.js";
import { redisCommand, storage } from "../src/storage.js";

it("runs migrations twice and checks queue, reservation and assignment constraints", async () => {
  const db = new PGlite();
  try {
    const run = () => migrate(async (sql, params) => {
      if (params) return db.query<{checksum?:string}>(sql, params);
      await db.exec(sql);
      return {rows:[]};
    });
    expect(await run()).toEqual(["001_core.sql"]);
    expect(await run()).toEqual([]);
    await db.exec(`
      INSERT INTO users(name,email,role,is_evaluation) VALUES
      ('a','a','RIDER',true), ('b','b','RIDER',true), ('c','c','CUSTOMER',true), ('d','d','RESTAURANT',true);
      INSERT INTO riders(id) SELECT id FROM users WHERE role='RIDER';
      INSERT INTO restaurants(id,name,latitude,longitude) SELECT id,name,20,85 FROM users WHERE name='d';
      INSERT INTO orders(customer_id,restaurant_id,total,delivery_lat,delivery_lng,status,payment_status)
        SELECT users.id,restaurants.id,450,20,85,'READY','SUCCEEDED' FROM users,restaurants WHERE users.name='c';
    `);
    const job = "INSERT INTO dispatch_jobs(order_id,job_type,deduplication_key) SELECT id,'DISPATCH_ORDER','dispatch:1' FROM orders";
    await db.exec(job);
    await expect(db.exec(job)).rejects.toMatchObject({code:"23505"});
    await db.exec("UPDATE dispatch_jobs SET status='COMPLETED'");
    await db.exec(job);
    const offer = (n:number) => "INSERT INTO dispatch_offers(order_id,rider_id,distance_meters,attempt_number) SELECT orders.id,users.id,200,"+n+" FROM orders,users WHERE users.name='a'";
    await db.exec(offer(1));
    await expect(db.exec(offer(2))).rejects.toMatchObject({code:"23505"});
    expect((await db.query("SELECT expires_at-created_at=interval '30 seconds' AS ok FROM dispatch_offers")).rows).toEqual([{ok:true}]);
    await db.exec("UPDATE dispatch_offers SET status='ACCEPTED'");
    await expect(db.exec("INSERT INTO assignments(offer_id,order_id,rider_id) SELECT dispatch_offers.id,order_id,users.id FROM dispatch_offers,users WHERE users.name='b'")).rejects.toMatchObject({code:"23503"});
    const assign = "INSERT INTO assignments(offer_id,order_id,rider_id) SELECT id,order_id,rider_id FROM dispatch_offers WHERE attempt_number=";
    await db.exec(assign+"1");
    await db.exec(offer(2));
    await db.exec("UPDATE dispatch_offers SET status='ACCEPTED'");
    await expect(db.exec(assign+"2")).rejects.toMatchObject({code:"23505"});
    await db.exec("UPDATE assignments SET ended_at=clock_timestamp()");
    await db.exec(assign+"2");
  } finally { await db.close(); }
}, 60000);

it("keeps liveness independent of storage and redacts probe errors", async () => {
  const app = await buildApp(false, {...storage({}), postgres:async()=>{throw Error("hidden-password");}});
  try {
    expect((await app.inject("/health")).statusCode).toBe(200);
    const result = await app.inject("/ready");
    expect(result.statusCode).toBe(503);
    expect(result.json()).toEqual({status:"unavailable",postgres:false,redis:false});
  } finally {await app.close();}
});
it("uses one Redis REST request for concurrent probes", async () => {
  const mock = vi.fn(async()=>Response.json({result:"PONG"}));
  vi.stubGlobal("fetch",mock);
  const app = await buildApp(false,{...storage({UPSTASH_REDIS_REST_URL:"https://example.upstash.io",UPSTASH_REDIS_REST_TOKEN:"fake"}),postgres:async()=>true});
  try {
    const results = await Promise.all([app.inject("/ready"),app.inject("/ready")]);
    for (const res of results) expect(res.json()).toEqual({status:"ready",postgres:true,redis:true});
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock).toHaveBeenCalledWith("https://example.upstash.io",expect.objectContaining({body:'["PING"]'}));
  } finally {vi.unstubAllGlobals(); await app.close();}
});
it("rejects insecure Redis endpoints",async()=>{
  await expect(redisCommand("http://example.upstash.io","fake",["PING"])).rejects.toThrow();
});
