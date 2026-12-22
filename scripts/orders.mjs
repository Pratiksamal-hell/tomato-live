import {createHmac,randomUUID} from "node:crypto";
import assert from "node:assert/strict";
const secret=process.env.PAYMENT_WEBHOOK_SECRET;
if(!secret)throw Error("Run npm run eval:setup and restart the server first.");
const base="http://127.0.0.1:3000/api";
async function post(route,data,expected,token,extra={}){
  const headers={"content-type":"application/json",...extra};
  if(token)headers.authorization="Bearer "+token;
  const res=await fetch(base+route,{method:"POST",headers,body:JSON.stringify(data),signal:AbortSignal.timeout(30000)});
  if(res.status!==expected)throw Error(route+" expected "+expected+" received "+res.status);
  return res.json();
}
const near={lat:20.2961,lng:85.8245};
const actors=await post("/eval/actors",{customers:1,restaurants:1,riders:0,near},200);
const customer=actors.customers[0].token;
const restaurant=actors.restaurants[0];
const key=randomUUID();
const create=total=>post("/orders",{restaurant_id:restaurant.id,delivery_location:near,total},
  total===450?201:409,customer,{"Idempotency-Key":key});
const [a,b]=await Promise.all([create(450),create(450)]);
assert.equal(a.id,b.id);assert.equal(a.total,450);
await create(451);
console.log("PASS: concurrent retries returned one order ID and a changed total was rejected");
const route="/orders/"+a.id+"/status";
await post(route,{status:"ACCEPTED"},409,restaurant.token);
const event={id:randomUUID(),type:"payment.succeeded",data:{order_id:a.id,amount:450}};
const t=Math.floor(Date.now()/1000);
const signature=createHmac("sha256",secret).update(t+"."+JSON.stringify(event)).digest("hex");
const pay=expected=>post("/payments/webhook",event,expected,undefined,{"X-Signature":"t="+t+",v1="+signature});
await pay(200);await pay(409);
console.log("PASS: unpaid acceptance blocked, signed test payment accepted, replay rejected");
await post(route,{status:"ACCEPTED"},200,restaurant.token);
const ready=await post(route,{status:"READY"},200,restaurant.token);
assert.equal(ready.status,"READY");
await post(route,{status:"CANCELLED"},403,customer);
await post(route,{status:"CANCELLED",reason:"Demo completed"},200,restaurant.token);
console.log("PASS: restaurant marked READY, customer cancellation denied, restaurant cancelled test order");
