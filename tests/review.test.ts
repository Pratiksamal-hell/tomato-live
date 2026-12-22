import {afterAll,beforeAll,it,expect,vi} from "vitest";
import {randomBytes,randomUUID,createHmac} from "node:crypto";
import {PGlite} from "@electric-sql/pglite";
import {buildApp} from "../src/app.js";
import {withAdmin} from "../src/admin.js";
import {etaMinutes} from "../src/tracking.js";
import {migrate} from "../src/schema.js";

const db=new PGlite();
const secret=randomBytes(32).toString("hex"),paymentSecret=randomBytes(32).toString("hex");
const app=await buildApp(false,undefined,{db,secret,paymentSecret,enabled:true,
  transaction:work=>db.transaction(tx=>work(tx))});
const headers=(token:string)=>({authorization:"Bearer "+token});
const summary=(token:string)=>app.inject({url:"/api/admin/dispatch",headers:headers(token)});
let id:string,tokens:string[];
beforeAll(async()=>{
  await migrate(async(sql,p)=>{if(p)return db.query<{checksum:string}>(sql,p);await db.exec(sql);return {rows:[]};});
  const batch=await app.inject({method:"POST",url:"/api/eval/actors",payload:{
    riders:1,restaurants:1,customers:1,near:{lat:20,lng:85},admins:1,role:"ADMIN"}});
  const actors=batch.json();
  expect(Object.keys(actors).sort()).toEqual(["customers","restaurants","riders"]);
  tokens=[actors.customers[0].token,actors.restaurants[0].token,actors.riders[0].token];
  const placed=await app.inject({method:"POST",url:"/api/orders",
    headers:{...headers(tokens[0]!),"idempotency-key":randomUUID()},
    payload:{restaurant_id:actors.restaurants[0].id,total:450,delivery_location:{lat:20,lng:85}}});
  expect(placed.statusCode).toBe(201);
  id=placed.json().id;
},60000);
afterAll(async()=>{await app.close();await db.close();});

it("does not issue public admin accounts or expose counts to ordinary actors",async()=>{
  expect((await db.query("SELECT id FROM users WHERE role='ADMIN'")).rows).toHaveLength(0);
  expect((await app.inject("/api/admin/dispatch")).statusCode).toBe(401);
  for(const token of tokens)expect((await summary(token)).statusCode).toBe(403);
});
it("only reports aggregate job counts and prevents admin order changes",async()=>{
  await db.query(`INSERT INTO dispatch_jobs(order_id,job_type,deduplication_key,available_at)
    VALUES($1,'DISPATCH_ORDER','sample',now()-interval '1 second')`,[id]);
  const old=await withAdmin(db,secret,async token=>{
    const resp=await summary(token);
    expect(resp.statusCode).toBe(200);
    expect(resp.headers["cache-control"]).toBe("no-store");
    expect(resp.json()).toEqual({pending:1,due:1,processing:0,expired_leases:0});
    const url="/api/orders/"+id;
    expect((await app.inject({url,headers:headers(token)})).statusCode).toBe(200);
    const cancel=await app.inject({method:"POST",url:url+"/status",headers:headers(token),payload:{status:"CANCELLED"}});
    expect(cancel.statusCode).toBe(403);
    expect((await app.inject({url,headers:headers(token)})).json().status).toBe("PLACED");
    return token;
  });
  expect((await summary(old)).statusCode).toBe(401);
});
it("revokes the account when the operator callback throws",async()=>{
  await expect(withAdmin(db,secret,async()=>{throw Error("test failure");})).rejects.toThrow("test failure");
  expect((await db.query("SELECT id FROM users WHERE role='ADMIN'")).rows).toHaveLength(0);
});
it("refuses a short key before creating an admin",async()=>{
  await expect(withAdmin(db,"short",async()=>true)).rejects.toThrow("configuration");
  expect((await db.query("SELECT id FROM users WHERE role='ADMIN'")).rows).toHaveLength(0);
});
it("preserves unknown, delivered, sub-minute and nearest-minute ETA semantics",()=>{
  expect([null,0,1,59,60,61,89,90,121,149,150,501].map(etaMinutes))
    .toEqual([null,0,1,1,1,1,1,2,2,2,3,8]);
});
it("publishes both payment defenses in OpenAPI",async()=>{
  const spec=(await app.inject("/docs/json")).json();
  const responses=spec.paths["/api/payments/webhook"].post.responses;
  expect(responses["401"].description).toMatch(/INVALID_SIGNATURE.*300/);
  expect(responses["409"].description).toMatch(/EVENT_REPLAY/);
  expect(spec.paths["/api/admin/dispatch"].get.security).toEqual([{bearerAuth:[]}]);
});
it("uses a symmetric 300-second window and applies a signed event only once",async()=>{
  const now=1800000000;
  const clock=vi.spyOn(Date,"now").mockReturnValue(now*1000);
  try{
    const send=(delta:number,event:string)=>{
      const t=now+delta;
      const payload=JSON.stringify({id:event,type:"payment.succeeded",data:{order_id:id,amount:450}});
      const signature=createHmac("sha256",paymentSecret).update(t+"."+payload).digest("hex");
      return app.inject({method:"POST",url:"/api/payments/webhook",payload,
        headers:{"content-type":"application/json","x-signature":"t="+t+",v1="+signature}});
    };
    for(const delta of [-301,301]){
      const bad=await send(delta,"boundary");
      expect(bad.statusCode).toBe(401);
      expect(bad.json().error).toMatchObject({code:"INVALID_SIGNATURE",request_id:expect.any(String)});
    }
    expect((await send(-300,"boundary")).statusCode).toBe(200);
    const duplicate=await send(300,"boundary");
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe("EVENT_REPLAY");
    expect((await db.query("SELECT id FROM order_events WHERE event_type='PAYMENT_SUCCEEDED'")).rows).toHaveLength(1);
  }finally{clock.mockRestore();}
});
