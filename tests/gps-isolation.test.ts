import {it,expect} from "vitest";
import {SignJWT} from "jose";
import {randomUUID,randomBytes} from "node:crypto";
import {storage} from "../src/storage.js";
import {buildApp} from "../src/app.js";
import {Dispatcher} from "../src/dispatch.js";

it("reserves one of fourteen PostgreSQL connections for rider pings",async()=>{
  const services=storage({DATABASE_URL:"postgresql://example.neon.tech/test"});
  try{
    expect(services.db?.options.max).toBe(13);
    expect(services.gpsDb?.options.max).toBe(1);
    expect(services.db).not.toBe(services.gpsDb);
  }finally{await services.close();}
});

it("isolates GPS from unavailable general reads and fails closed on deactivation or outage",async()=>{
  const id=randomUUID(),secret=randomBytes(32).toString("hex");
  const token=await new SignJWT({role:"RIDER",evaluation:true}).setSubject(id)
    .setProtectedHeader({alg:"HS256"}).setIssuer("tomato-live").setAudience("tomato-live-api")
    .setIssuedAt().setExpirationTime("5m").sign(new TextEncoder().encode(secret));
  let active=true,offline=false,writes=0,checks=0;
  const db={async query(){throw Error("general pool unavailable");}};
  const gpsDb={async query(_sql:string,params:unknown[]){
    checks++;
    expect(params).toEqual([[id]]);
    if(offline)throw Error("unavailable");
    return {rows:active?[{id}]:[]};
  }};
  const dispatch=new Dispatcher(db,async()=>{throw Error("unused");},{
    async ping(){writes++;},async nearby(){return [];}
  });
  const app=await buildApp(false,undefined,{db,gpsDb,dispatch,enabled:true,secret});
  const send=(owner=id)=>app.inject({method:"POST",url:"/api/riders/"+owner+"/location",
    headers:{authorization:"Bearer "+token},payload:{lat:20,lng:85}});
  try{
    await app.ready();
    await dispatch.stop();
    expect((await send(randomUUID())).statusCode).toBe(403);
    expect(checks).toBe(0);
    const reply=await send();
    expect(reply.statusCode).toBe(200);
    expect(reply.headers["server-timing"]).toMatch(/^auth;dur=[\d.]+, location;dur=[\d.]+$/);
    active=false;
    expect((await send()).statusCode).toBe(401);
    offline=true;
    expect((await send()).statusCode).toBe(503);
    expect(writes).toBe(1);
    expect(checks).toBe(3);
  }finally{await app.close();}
});

it("groups GPS arrivals during a busy query and rechecks the same rider",async()=>{
  const {riderChecks}=await import("../src/auth.js");
  let start!:()=>void,finish!:()=>void;
  const started=new Promise<void>(resolve=>{start=resolve;});
    const release=new Promise<void>(resolve=>{finish=resolve;});
  const batches:string[][]=[];
  const check=riderChecks({async query(_sql,params){
    batches.push(params[0] as string[]);
    if(batches.length===1){
      start();
      await release;
      return {rows:[{id:"a"}]};
    }
    return {rows:[{id:"b"}]};
  }},true);
  const first=check("a");
  await started;
  const second=check("a");
  await new Promise(resolve=>setTimeout(resolve,15));
  const third=check("b");
  expect(batches).toEqual([["a"]]);
  finish();
  expect(await Promise.all([first,second,third])).toEqual([true,false,true]);
  expect(batches).toEqual([["a"],["a","b"]]);
});

it("drains queued GPS checks after a failed batch and bounds query size",async()=>{
  const {riderChecks}=await import("../src/auth.js");
  const sizes:number[]=[];
  const check=riderChecks({async query(_sql,params){
    sizes.push((params[0] as string[]).length);
    if(sizes.length===1)throw Error("offline");
    return {rows:[{id:"128"}]};
  }},true);
  const results=await Promise.allSettled(Array.from({length:129},(_,i)=>check(String(i))));
  expect(sizes).toEqual([128,1]);
  expect(results.filter(r=>r.status==="rejected")).toHaveLength(128);
  expect(results[128]).toEqual({status:"fulfilled",value:true});
});
