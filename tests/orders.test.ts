import {afterAll,beforeAll,it,expect} from "vitest";
import {randomUUID,createHmac,randomBytes} from "node:crypto";
import {PGlite} from "@electric-sql/pglite";
import {buildApp} from "../src/app.js";
import {migrate} from "../src/schema.js";
const pg=new PGlite();
const paymentSecret=randomBytes(32).toString("hex");
const app=await buildApp(false,undefined,{db:pg,enabled:true,secret:randomBytes(32).toString("hex"),
  paymentSecret,transaction:fn=>pg.transaction(t=>fn(t))});
type User={id:string,token:string};
let c:User,other:User,r:User,driver:User,secondDriver:User;
beforeAll(async()=>{
  await migrate(async(sql,p)=>{if(p)return pg.query<{checksum:string}>(sql,p);await pg.exec(sql);return {rows:[]};});
  const res=await app.inject({method:"POST",url:"/api/eval/actors",payload:{riders:2,customers:2,restaurants:1,near:{lat:20,lng:85}}});
  const a=res.json();[c,other]=a.customers;[r]=a.restaurants;[driver,secondDriver]=a.riders;
},60000);
afterAll(async()=>{await app.close();await pg.close();});
function order(key:string=randomUUID(),total=450,user=c){
  return app.inject({method:"POST",url:"/api/orders",headers:{authorization:"Bearer "+user.token,"idempotency-key":key},
    payload:{total,restaurant_id:r.id,delivery_location:{lat:20.3,lng:85.8}}});
}
function get(id:string,user=c){
  return app.inject({url:"/api/orders/"+id,headers:{authorization:"Bearer "+user.token}});
}
function status(id:string,state:string,user=r,reason=""){
  return app.inject({method:"POST",url:"/api/orders/"+id+"/status",headers:{authorization:"Bearer "+user.token},payload:{status:state,reason}});
}
function pay(id:string,event:string=randomUUID(),amount=450,type="payment.succeeded",offset=0,extra=""){
  const t=Math.floor(Date.now()/1000)+offset;
  const body=JSON.stringify({id:event,type,data:{order_id:id,amount}},null,2);
  const mac=createHmac("sha256",paymentSecret).update(t+"."+body).digest("hex");
  return app.inject({method:"POST",url:"/api/payments/webhook",payload:body+extra,
    headers:{"content-type":"application/json","x-signature":"t="+t+",v1="+mac}});
}
async function accepted(){
  const id=(await order()).json().id;
  expect((await pay(id)).statusCode).toBe(200);
  expect((await status(id,"ACCEPTED")).statusCode).toBe(200);
  return id;
}
// Insert accepted offers and assignments in isolated storage to exercise the read/transition
// contract independently of the dispatch worker. Ended rows emulate existing assignment history.
async function assigned(id:string,rider:User,attempt=1,ended=false){
  await pg.query(`WITH offer AS (INSERT INTO dispatch_offers(order_id,rider_id,status,attempt_number,distance_meters,responded_at)
    VALUES($1,$2,'ACCEPTED',$3,50,clock_timestamp()) RETURNING *)
    INSERT INTO assignments(order_id,rider_id,offer_id,assigned_at,ended_at,end_reason)
    SELECT order_id,rider_id,id,statement_timestamp(),
      CASE WHEN $4::boolean THEN statement_timestamp() ELSE NULL END,
      CASE WHEN $4::boolean THEN 'RELEASED' ELSE NULL END FROM offer`,[id,rider.id,attempt,ended]);
}
it("returns numeric totals and a stable replay even after payment",async()=>{
  const a=await order("stable");
  expect(a.statusCode).toBe(201);expect(a.json().total).toBe(450);
  await pay(a.json().id);
  expect((await order("stable")).json()).toEqual(a.json());
  expect((await order("stable",451)).statusCode).toBe(409);
  expect((await order("stable",450,other)).json().id).not.toBe(a.json().id);
});
it("rejects invalid money and unauthorized creation",async()=>{
  expect((await order("a",0.001)).statusCode).toBe(400);
  expect((await order("b",10,r)).statusCode).toBe(403);
});
it("blocks other customers, unassigned riders and unpaid acceptance",async()=>{
  const id=(await order()).json().id;
  for(const user of [other,driver])expect((await get(id,user)).statusCode).toBe(403);
  expect((await status(id,"ACCEPTED")).statusCode).toBe(409);
  expect((await status(id,"READY")).statusCode).toBe(409);
});
it("checks exact signed bytes, timestamp, amount and event replay",async()=>{
  const id=(await order()).json().id;
  expect((await pay(id,"modified",450,"payment.succeeded",0," ")).statusCode).toBe(401);
  expect((await pay(id,"old",450,"payment.succeeded",-600)).statusCode).toBe(401);
  expect((await pay(id,"bad",449)).statusCode).toBe(409);
  expect((await get(id)).json().payment_status).toBe("PENDING");
  expect((await pay(id,"first")).statusCode).toBe(200);
  expect((await pay(id,"first")).statusCode).toBe(409);
  expect((await pay(id,"late",450,"payment.failed")).json().ignored).toBe(true);
  expect((await get(id)).json().payment_status).toBe("SUCCEEDED");
});
it("queues once with no inline dispatch, restricts cancellation and retires jobs",async()=>{
  const id=await accepted();
  expect((await status(id,"READY",c)).statusCode).toBe(403);
  expect((await status(id,"READY")).statusCode).toBe(200);
  expect((await status(id,"READY")).statusCode).toBe(409);
  const jobs=async()=> (await pg.query("SELECT status FROM dispatch_jobs WHERE order_id=$1",[id])).rows;
  expect(await jobs()).toEqual([{status:"PENDING"}]);
  expect((await pg.query("SELECT id FROM dispatch_offers WHERE order_id=$1",[id])).rows).toEqual([]);
  expect((await status(id,"CANCELLED",c,"reason")).statusCode).toBe(403);
  expect((await status(id,"CANCELLED")).statusCode).toBe(400);
  expect((await status(id,"CANCELLED",r,"closed")).statusCode).toBe(200);
  expect(await jobs()).toEqual([{status:"COMPLETED"}]);
});
it("handles a payment arriving after cancellation without reopening the order",async()=>{
  const id=(await order()).json().id;
  expect((await status(id,"CANCELLED",c)).statusCode).toBe(200);
  await pay(id);
  expect((await get(id)).json().status).toBe("CANCELLED");
  expect((await pg.query("SELECT id FROM order_events WHERE order_id=$1 AND event_type='REFUND_REQUIRED'",[id])).rows).toHaveLength(1);
});
it("rolls back READY if the queue insert fails",async()=>{
  const id=await accepted();
  await pg.query("INSERT INTO dispatch_jobs(order_id,job_type,deduplication_key) VALUES($1,'DISPATCH_ORDER',$2)",[id,"dispatch:"+id]);
  expect((await status(id,"READY")).statusCode).toBe(500);
  expect((await get(id)).json().status).toBe("ACCEPTED");
  expect((await pg.query("SELECT id FROM order_events WHERE order_id=$1 AND event_type='READY'",[id])).rows).toHaveLength(0);
});
it("allows an assigned rider to pick up and deliver, releasing the slot",async()=>{
  const id=await accepted();
  await status(id,"READY");
  await assigned(id,driver);
  expect((await get(id)).json()).toMatchObject({status:"READY",rider_id:driver.id});
  expect((await status(id,"PICKED_UP",driver)).statusCode).toBe(200);
  expect((await get(id,driver)).json()).toMatchObject({status:"PICKED_UP",rider_id:driver.id});
  expect((await status(id,"CANCELLED",r,"closed")).statusCode).toBe(409);
  expect((await status(id,"DELIVERED",driver)).statusCode).toBe(200);
  expect((await pg.query("SELECT id FROM assignments WHERE order_id=$1 AND ended_at IS NULL",[id])).rows).toHaveLength(0);
  // Keep historical delivery confirmation for the customer and restaurant (the API benchmark uses it).
  for(const user of [c,r])expect((await get(id,user)).json()).toMatchObject({status:"DELIVERED",rider_id:driver.id});
  expect((await get(id,driver)).statusCode).toBe(403);
  expect((await get(id,other)).statusCode).toBe(403);
});
it("omits rider identity for unassigned orders and ignores ended assignments while active",async()=>{
  const id=await accepted();
  expect((await get(id)).json()).not.toHaveProperty("rider_id");
  expect((await status(id,"READY")).statusCode).toBe(200);
  await assigned(id,driver,1,true);
  expect((await get(id)).json()).toMatchObject({status:"READY"});
  expect((await get(id)).json()).not.toHaveProperty("rider_id");
  expect((await get(id,driver)).statusCode).toBe(403);
  await assigned(id,secondDriver,2);
  // A more recent ended row must not hide the active rider.
  await assigned(id,driver,3,true);
  expect((await get(id)).json()).toMatchObject({status:"READY",rider_id:secondDriver.id});
  expect((await get(id,secondDriver)).json()).toMatchObject({status:"READY",rider_id:secondDriver.id});
  expect((await get(id,driver)).statusCode).toBe(403);
});
it("omits rider identity on cancellation but retains the ended assignment for audit",async()=>{
  const id=await accepted();
  expect((await status(id,"READY")).statusCode).toBe(200);
  await assigned(id,driver);
  expect((await get(id)).json()).toMatchObject({status:"READY",rider_id:driver.id});
  expect((await status(id,"CANCELLED",r,"closed")).statusCode).toBe(200);
  for(const user of [c,r]){
    const res=await get(id,user);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({status:"CANCELLED"});
    expect(res.json()).not.toHaveProperty("rider_id");
  }
  expect((await get(id,driver)).statusCode).toBe(403);
  expect((await get(id,other)).statusCode).toBe(403);
  const {rows}=await pg.query<{rider_id:string,ended_at:unknown,end_reason:string}>("SELECT rider_id,ended_at,end_reason FROM assignments WHERE order_id=$1",[id]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({rider_id:driver.id,end_reason:"CANCELLED"});
  expect(rows[0]?.ended_at).toBeTruthy();
});
it("records only one placement event when the client retries",async()=>{
  const key=randomUUID();
  const id=(await order(key)).json().id;
  expect((await order(key)).json().id).toBe(id);
  const {rows}=await pg.query("SELECT actor_id FROM order_events WHERE order_id=$1 AND event_type='PLACED'",[id]);
  expect(rows).toEqual([{actor_id:c.id}]);
});
it("deduplicates payment side effects after cancellation",async()=>{
  const id=(await order()).json().id;
  expect((await status(id,"CANCELLED",c)).statusCode).toBe(200);
  const event=randomUUID();
  expect((await pay(id,event)).json().ignored).toBe(false);
  expect((await pay(id,event)).statusCode).toBe(409);
  expect((await pay(id)).json().ignored).toBe(true);
  const {rows}=await pg.query("SELECT event_type FROM order_events WHERE order_id=$1 AND event_type IN ('REFUND_REQUIRED','PAYMENT_SUCCEEDED') ORDER BY event_type",[id]);
  expect(rows).toEqual([{event_type:"PAYMENT_SUCCEEDED"},{event_type:"REFUND_REQUIRED"}]);
});
it("allows a failed payment to recover once, preserving both event records",async()=>{
  const id=(await order()).json().id;
  expect((await pay(id,randomUUID(),450,"payment.failed")).json().ignored).toBe(false);
  expect((await status(id,"ACCEPTED")).statusCode).toBe(409);
  expect((await pay(id)).json().ignored).toBe(false);
  expect((await status(id,"ACCEPTED")).statusCode).toBe(200);
  const {rows}=await pg.query<{event_type:string}>("SELECT event_type FROM order_events WHERE order_id=$1 ORDER BY id",[id]);
  expect(rows.map(x=>x.event_type)).toEqual(["PLACED","PAYMENT_FAILED","PAYMENT_SUCCEEDED","ACCEPTED"]);
});
