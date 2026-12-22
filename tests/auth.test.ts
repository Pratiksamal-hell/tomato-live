import {beforeAll,afterAll,expect,it} from "vitest";
import {randomBytes} from "node:crypto";
import {SignJWT} from "jose";
import {PGlite} from "@electric-sql/pglite";
import {buildApp} from "../src/app.js";
import {migrate} from "../src/schema.js";
const pg=new PGlite();
const secret=randomBytes(32).toString("hex");
const db={query:(sql:string,params:unknown[])=>pg.query<Record<string,unknown>>(sql,params)};
const app=await buildApp(false,undefined,{db,secret,enabled:true});
const payload={riders:2,restaurants:1,customers:1,near:{lat:20.3,lng:85.8},rider_capacity:2};
const create={method:"POST" as const,url:"/api/eval/actors",payload};
type Entry={id:string,token:string};
let rider:Entry,other:Entry,customer:Entry,restaurant:Entry;
const get=(url:string,token:string)=>app.inject({url,headers:{authorization:"Bearer "+token}});
beforeAll(async()=>{
  await migrate(async(sql,params)=>{
    if(params) return pg.query<{checksum?:string}>(sql,params);
    await pg.exec(sql);return {rows:[]};
  });
  const response=await app.inject(create);
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  const data=response.json();
  [rider,other]=data.riders;
  customer=data.customers[0];restaurant=data.restaurants[0];
},60000);
afterAll(async()=>{await app.close();await pg.close();});
it("disables provisioning by default",async()=>{
  const off=await buildApp();
  try{expect((await off.inject(create)).statusCode).toBe(404);}finally{await off.close();}
});
it("fails closed with a short secret",async()=>{
  await expect(buildApp(false,undefined,{db,secret:"short",enabled:true})).rejects.toThrow("configuration");
});
it("stores profiles with matching IDs and location",async()=>{
  expect((await pg.query("SELECT id,latitude,longitude FROM restaurants")).rows).toEqual([{id:restaurant.id,latitude:20.3,longitude:85.8}]);
  expect((await get("/api/riders/"+rider.id+"/profile",rider.token)).json()).toEqual({id:rider.id,capacity:2,is_available:true});
});
it("recognizes the three roles",async()=>{
  for(const [actor,role] of [[rider,"RIDER"],[customer,"CUSTOMER"],[restaurant,"RESTAURANT"]] as const)
    expect((await get("/api/auth/me",actor.token)).json()).toEqual({id:actor.id,role});
});
it("denies another rider and customer",async()=>{
  for(const actor of [other,customer])expect((await get("/api/riders/"+rider.id+"/profile",actor.token)).statusCode).toBe(403);
});
it("rejects expired, modified and missing tokens",async()=>{
  const expired=await new SignJWT({role:"RIDER",evaluation:true}).setSubject(rider.id).setIssuer("tomato-live").setAudience("tomato-live-api")
    .setIssuedAt(1).setExpirationTime(2).setProtectedHeader({alg:"HS256"}).sign(new TextEncoder().encode(secret));
  for(const token of [expired,"x"+rider.token,""])expect((await get("/api/auth/me",token)).statusCode).toBe(401);
});
it("checks account deactivation",async()=>{
  await pg.query("UPDATE users SET is_active=false WHERE id=$1",[other.id]);
  expect((await get("/api/auth/me",other.token)).statusCode).toBe(401);
});
it("rejects excessive batches and invalid coordinates",async()=>{
  for(const change of [{riders:501},{near:{lat:95,lng:1}},{rider_capacity:0}])
    expect((await app.inject({...create,payload:{...payload,...change}})).statusCode).toBe(400);
});
it("rolls back every user if a profile fails",async()=>{
  await pg.exec("ALTER TABLE riders ADD CONSTRAINT test_cap CHECK (capacity<10)");
  expect((await app.inject({...create,payload:{...payload,rider_capacity:11}})).statusCode).toBe(500);
  expect((await pg.query("SELECT count(*)::int AS n FROM users")).rows).toEqual([{n:4}]);
});
