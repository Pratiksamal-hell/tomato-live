import {afterAll,beforeAll,it,expect} from "vitest";
import {randomBytes} from "node:crypto";
import {PGlite} from "@electric-sql/pglite";
import {buildApp} from "../src/app.js";
import {migrate} from "../src/schema.js";
import {Dispatcher} from "../src/dispatch.js";
import type {Transaction} from "../src/orders.js";
import type {Candidate} from "../src/location.js";

const pg=new PGlite();
const transaction:Transaction=fn=>pg.transaction(t=>fn(t));
let points:Candidate[]=[];
const dispatch=new Dispatcher(pg,transaction,{async ping(){},async nearby(){return points;}});
const app=await buildApp(false,undefined,{db:pg,enabled:true,secret:randomBytes(32).toString("hex"),transaction,dispatch});
type User={id:string,token:string};
let a:User,b:User,c:User,r:User;
beforeAll(async()=>{
  await migrate(async(sql,p)=>{if(p)return pg.query<{checksum:string}>(sql,p);await pg.exec(sql);return {rows:[]};});
  const res=await app.inject({method:"POST",url:"/api/eval/actors",payload:{riders:2,rider_capacity:1,customers:1,restaurants:1,near:{lat:20,lng:85}}});
  await dispatch.stop(); // Drive each claim explicitly.
  const actors=res.json();[c]=actors.customers;[r]=actors.restaurants;[a,b]=actors.riders;
},60000);
afterAll(async()=>{await app.close();await pg.close();});
async function ready(){
  const id=(await pg.query<{id:string}>(`INSERT INTO orders(customer_id,restaurant_id,total,delivery_lat,delivery_lng,status,payment_status)
    VALUES($1,$2,200,20,85,'READY','SUCCEEDED') RETURNING id`,[c.id,r.id])).rows[0]!.id;
  await pg.query("INSERT INTO dispatch_jobs(order_id,job_type,deduplication_key) VALUES($1,'DISPATCH_ORDER',$2)",[id,"dispatch:"+id]);
  return id;
}
const ping=(owner:User,caller:User,lat=20)=>app.inject({method:"POST",url:"/api/riders/"+owner.id+"/location",
  headers:{authorization:"Bearer "+caller.token},payload:{lat,lng:85}});
it("allows only the rider's own valid coordinates",async()=>{
  expect((await ping(a,a)).statusCode).toBe(200);
  expect((await ping(a,b)).statusCode).toBe(403);
  expect((await ping(a,c)).statusCode).toBe(403);
  expect((await ping(a,a,100)).statusCode).toBe(400);
});
it("denies access to another rider's offers",async()=>{
  const reply=await app.inject({url:"/api/riders/"+a.id+"/offers",headers:{authorization:"Bearer "+b.token}});
  expect(reply.statusCode).toBe(403);
});
it("excludes stale pings and recovers a lost processing lease",async()=>{
  const id=await ready();
  points=[{id:a.id,meters:10,seen:Date.now()-61000}];
  await dispatch.batch();
  expect((await dispatch.offers(a.id)).offers).toHaveLength(0);
  await pg.query("UPDATE dispatch_jobs SET status='PROCESSING',lease_token=gen_random_uuid(),lease_until=now()-interval '1 second' WHERE order_id=$1",[id]);
  points=[{id:b.id,meters:90,seen:Date.now()},{id:a.id,meters:10,seen:Date.now()}];
  await dispatch.batch();
  expect((await dispatch.offers(a.id)).offers[0]?.order_id).toBe(id);
  await pg.query("TRUNCATE orders CASCADE");
});
it("rejects expired acceptance before cleanup and rotates to the next rider",async()=>{
  const id=await ready();
  points=[{id:a.id,meters:10,seen:Date.now()},{id:b.id,meters:90,seen:Date.now()}];
  await dispatch.batch();
  const old=String((await dispatch.offers(a.id)).offers[0]?.offer_id);
  await pg.exec(`UPDATE dispatch_offers SET created_at=now()-interval '31 seconds',expires_at=now()-interval '1 second';
    UPDATE dispatch_jobs SET available_at=now() WHERE job_type='EXPIRE_OFFER'`);
  await expect(dispatch.accept(a.id,old)).rejects.toThrow("OFFER_UNAVAILABLE");
  await dispatch.batch();await dispatch.batch();
  const replacement=(await dispatch.offers(b.id)).offers[0]!;
  expect(replacement.order_id).toBe(id);
  await expect(dispatch.accept(a.id,String(replacement.offer_id))).rejects.toThrow("OFFER_NOT_FOUND");
  await dispatch.accept(b.id,String(replacement.offer_id));
  await pg.query("TRUNCATE orders CASCADE");
});
it("counts reservations and active assignments against the same capacity",async()=>{
  points=[{id:a.id,meters:10,seen:Date.now()}];
  const id=await ready();await dispatch.batch();
  await ready();await dispatch.batch();
  const offers=(await dispatch.offers(a.id)).offers;
  expect(offers).toHaveLength(1);
  expect(offers[0]?.order_id).toBe(id);
  await dispatch.accept(a.id,String(offers[0]?.offer_id));
  await ready();await dispatch.batch();
  expect((await dispatch.offers(a.id)).offers).toHaveLength(0);
});

it("shares one pickup search per batch and writes a single expiry and event per reservation",async()=>{
  await pg.query("TRUNCATE orders CASCADE");
  let lookups=0;
  const worker=new Dispatcher(pg,transaction,{async ping(){},async nearby(){
    lookups++;
    return [a,b].map((u,i)=>({id:u.id,meters:10+i,seen:Date.now()}));
  }});
  await ready();await ready();
  await worker.batch();
  expect(lookups).toBe(1);
  expect((await pg.query("SELECT * FROM order_events WHERE event_type='OFFERED'")).rows).toHaveLength(2);
  expect((await pg.query("SELECT * FROM dispatch_jobs WHERE job_type='EXPIRE_OFFER' AND status='PENDING'")).rows).toHaveLength(2);
  await ready();await worker.batch();
  expect(lookups).toBe(2);
});
it("a repeated acceptance cannot add an event or leave an active expiry",async()=>{
  await pg.query("TRUNCATE orders CASCADE");
  points=[{id:a.id,meters:10,seen:Date.now()}];
  const id=await ready();await dispatch.batch();
  const offer=String((await dispatch.offers(a.id)).offers[0]?.offer_id);
  await dispatch.accept(a.id,offer);
  await expect(dispatch.accept(a.id,offer)).rejects.toThrow("OFFER_UNAVAILABLE");
  expect((await pg.query("SELECT * FROM order_events WHERE order_id=$1 AND event_type='ASSIGNED'",[id])).rows).toHaveLength(1);
  expect((await pg.query("SELECT * FROM dispatch_jobs WHERE order_id=$1 AND status<>'COMPLETED'",[id])).rows).toHaveLength(0);
});
it("drops a stale nearest point without blocking another online rider",async()=>{
  await pg.query("TRUNCATE orders CASCADE");
  points=[{id:a.id,meters:1,seen:Date.now()-61000},{id:b.id,meters:10,seen:Date.now()}];
  const id=await ready();await dispatch.batch();
  expect((await dispatch.offers(b.id)).offers[0]?.order_id).toBe(id);
});
it("expands to an online rider beyond 5 km only once demand rises",async()=>{
  await pg.query("TRUNCATE orders CASCADE");
  points=[{id:a.id,meters:6100,seen:Date.now()},{id:b.id,meters:8200,seen:Date.now()}];
  await ready();await dispatch.batch();
  expect((await dispatch.offers(a.id)).offers).toHaveLength(0);
  await ready();await ready();await dispatch.batch();
  expect((await dispatch.offers(a.id)).offers).toHaveLength(1);
  expect((await dispatch.offers(b.id)).offers).toHaveLength(0);
  expect((await pg.query("SELECT metadata FROM order_events WHERE event_type='OFFERED'")).rows[0]).toMatchObject({metadata:{surge:true,radius_m:8000}});
});
it("makes a two-drop route visible only to its rider",async()=>{
  await pg.query("TRUNCATE orders CASCADE");
  await pg.query("UPDATE riders SET capacity=2 WHERE id=$1",[a.id]);
  points=[{id:a.id,meters:50,seen:Date.now()}];
  for(let i=0;i<2;i++){
    await ready();await dispatch.batch();
    const offer=String((await dispatch.offers(a.id)).offers[0]?.offer_id);
    await dispatch.accept(a.id,offer);
  }
  const url="/api/riders/"+a.id+"/route";
  const view=(u:User)=>app.inject({url,headers:{authorization:"Bearer "+u.token}});
  expect((await view(b)).statusCode).toBe(403);
  const route=(await view(a)).json().routes[0];
  expect(route.batched).toBe(true);
  expect(route.stops).toHaveLength(3);
});

it("rechecks rider activity on every GPS round",async()=>{
  expect((await ping(a,a)).statusCode).toBe(200);
  await pg.query("UPDATE users SET is_active=false WHERE id=$1",[a.id]);
  try{expect((await ping(a,a)).statusCode).toBe(401);}
  finally{await pg.query("UPDATE users SET is_active=true WHERE id=$1",[a.id]);}
  expect((await ping(a,a)).statusCode).toBe(200);
});
it("defers a failed GEO lookup and recovers with just one offer",async()=>{
  await pg.query("TRUNCATE orders CASCADE");
  const id=await ready();
  const offline=new Dispatcher(pg,transaction,{
    async ping(){},async nearby(){throw Error("GEO_RESPONSE");}
  });
  await offline.batch();
  expect((await pg.query("SELECT status,lease_token FROM dispatch_jobs WHERE order_id=$1",[id])).rows)
    .toEqual([{status:"PENDING",lease_token:null}]);
  expect((await pg.query("SELECT id FROM dispatch_offers WHERE order_id=$1",[id])).rows).toHaveLength(0);
  await pg.query("UPDATE dispatch_jobs SET available_at=now() WHERE order_id=$1",[id]);
  points=[{id:a.id,meters:100,seen:Date.now()}];
  await dispatch.batch();await dispatch.batch();
  expect((await pg.query("SELECT rider_id FROM dispatch_offers WHERE order_id=$1",[id])).rows)
    .toEqual([{rider_id:a.id}]);
});

it("returns only the signed-in rider's live offers and rechecks deactivation",async()=>{
  await pg.query("TRUNCATE orders CASCADE");
  const id=await ready();
  points=[{id:a.id,meters:10,seen:Date.now()}];
  await dispatch.batch();
  const poll=(u:User)=>app.inject({url:"/api/riders/"+u.id+"/offers",headers:{authorization:"Bearer "+u.token}});
  const [own,other]=await Promise.all([poll(a),poll(b)]);
  expect(own.json()).toEqual({offers:[{order_id:id,offer_id:expect.any(String)}]});
  expect(other.json()).toEqual({offers:[]});
  await pg.query("UPDATE users SET is_active=false WHERE id=$1",[a.id]);
  try{
    expect((await poll(a)).statusCode).toBe(401);
    expect((await dispatch.offers(a.id)).offers).toEqual([]);
  }finally{await pg.query("UPDATE users SET is_active=true WHERE id=$1",[a.id]);}
});
