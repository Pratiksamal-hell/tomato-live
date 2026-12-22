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
const near={lat:10+Math.random()*15,lng:72+Math.random()*14};
const actors=await post("/eval/actors",{customers:2,restaurants:1,riders:1,rider_capacity:1,near},200);
const [a]=actors.riders;
const [restaurant]=actors.restaurants;
const customer=actors.customers[0].token;
const path=r=>"/riders/"+r.id;
const ping=()=>Promise.all([a].map((r,i)=>post(path(r)+"/location",{...near,lat:near.lat+i*0.005},200,r.token)));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function get(route,token){
  const res=await fetch(base+route,{headers:{authorization:"Bearer "+token},signal:AbortSignal.timeout(15000)});
  assert.equal(res.status,200,route);
  return res.json();
}
const change=(id,status,token)=>post("/orders/"+id+"/status",{status},200,token);
const open=new Set();
async function prepare(){
  const {id}=await post("/orders",{restaurant_id:restaurant.id,total:450,delivery_location:{...near,lat:near.lat+0.03}},201,customer,{"Idempotency-Key":randomUUID()});
  open.add(id);
  const event={id:randomUUID(),type:"payment.succeeded",data:{order_id:id,amount:450}};
  const t=Math.floor(Date.now()/1000);
  const mac=createHmac("sha256",secret).update(t+"."+JSON.stringify(event)).digest("hex");
  await post("/payments/webhook",event,200,undefined,{"X-Signature":"t="+t+",v1="+mac});
  await change(id,"ACCEPTED",restaurant.token);
  return id;
}
try{
  const id=await prepare();
  const ask=(question,token=customer,code=200)=>post("/support/ask",{order_id:id,question},code,token);
  await ask("Where is my order?",actors.customers[1].token,404);
  await ask("Where is my order?",a.token,403);
  await post("/support/ask",{order_id:id,question:"Where is my order?"},401);
  console.log("PASS: other customer, rider and missing credentials denied");
  const current=await ask("Where is my order?");
  assert.equal(current.status,"ACCEPTED");
  assert.equal(current.intent,"TRACK");
  assert.equal(current.eta_minutes,null);
  const delay=await ask("Why is it late?");
  assert.equal(delay.delay_reason,"AWAITING_READY");
  assert.deepEqual(delay.tools_called,["get_order","get_tracking","classify_delay"]);
  console.log("PASS:",delay.answer);
  await ping();
  await change(id,"READY",restaurant.token);
  let offer;
  for(let i=0;i<20 && !offer;i++){
    offer=(await get(path(a)+"/offers",a.token)).offers.find(o=>o.order_id===id);
    if(!offer)await pause(700);
  }
  assert.ok(offer,"No offer received");
  await post(path(a)+"/offers/"+offer.offer_id+"/accept",{},200,a.token);
  await change(id,"PICKED_UP",a.token);
  await ping();
  const moving=await ask("When will my food arrive?");
  assert.equal(moving.status,"PICKED_UP");
  assert.ok(moving.eta_minutes>0);
  console.log("PASS:",moving.answer);
  await change(id,"DELIVERED",a.token);
  open.delete(id);
  const final=await ask("Where is my order?");
  assert.equal(final.status,"DELIVERED");
  assert.equal(final.eta_minutes,0);
  console.log("PASS:",final.answer);
}finally{
  for(const id of open)await post("/orders/"+id+"/status",{status:"CANCELLED",reason:"Support check cleanup"},200,restaurant.token).catch(()=>console.warn("Review test order",id));
}
