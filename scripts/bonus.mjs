import {createHmac,randomUUID} from "node:crypto";
import assert from "node:assert/strict";
// Run without arguments for localhost. The only hosted target is this project's demo.
const args=process.argv.slice(2);
const hosted=args.length===1 && args[0]==="--render";
if(args.length && !hosted)throw Error("Only --render is supported");
const secret=hosted?process.env.RENDER_PAYMENT_WEBHOOK_SECRET:process.env.PAYMENT_WEBHOOK_SECRET;
if(!secret)throw Error(hosted?"Set RENDER_PAYMENT_WEBHOOK_SECRET in this terminal":"Local payment secret missing");
const base=hosted?"https://tomato-live-2wor.onrender.com/api":"http://127.0.0.1:3000/api";
console.log("Target",base);
async function request(url,options){
  return fetch(url,{...options,redirect:"error"});
}
const ready=await request(new URL("/ready",base),{signal:AbortSignal.timeout(90000)});
assert.equal(ready.status,200);
const state=await ready.json();
assert.ok(state.postgres===true && state.redis===true,"Storage unavailable");
async function post(route,data,expected,token,extra={}){
  const headers={"content-type":"application/json",...extra};
  if(token)headers.authorization="Bearer "+token;
  const res=await request(base+route,{method:"POST",headers,body:JSON.stringify(data),signal:AbortSignal.timeout(30000)});
  if(res.status!==expected)throw Error(route+" expected "+expected+" received "+res.status);
  return res.json();
}
const near={lat:10+Math.random()*15,lng:72+Math.random()*14};
const actors=await post("/eval/actors",{customers:2,restaurants:1,riders:1,rider_capacity:2,near},200);
const [a]=actors.riders;
const [restaurant]=actors.restaurants;
const customer=actors.customers[0].token;
const path=r=>"/riders/"+r.id;
const ping=()=>Promise.all([a].map((r,i)=>post(path(r)+"/location",{...near,lat:near.lat+i*0.005},200,r.token)));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function get(route,token){
  const res=await request(base+route,{headers:{authorization:"Bearer "+token},signal:AbortSignal.timeout(15000)});
  assert.equal(res.status,200,route);
  return res.json();
}
const change=(id,status,token)=>post("/orders/"+id+"/status",{status},200,token);
const open=new Set();
async function prepare(offset){
  const {id}=await post("/orders",{restaurant_id:restaurant.id,total:450,delivery_location:{...near,lat:near.lat+offset}},201,customer,{"Idempotency-Key":randomUUID()});
  open.add(id);
  const event={id:randomUUID(),type:"payment.succeeded",data:{order_id:id,amount:450}};
  const t=Math.floor(Date.now()/1000);
  const mac=createHmac("sha256",secret).update(t+"."+JSON.stringify(event)).digest("hex");
  await post("/payments/webhook",event,200,undefined,{"X-Signature":"t="+t+",v1="+mac});
  await change(id,"ACCEPTED",restaurant.token);
  return id;
}
const route=()=>get(path(a)+"/route",a.token);
const move=async lat=>post(path(a)+"/location",{...near,lat},200,a.token);
async function waitFor(id,ms=25000){
  const deadline=Date.now()+ms;
  while(Date.now()<deadline){
    const {offers}=await get(path(a)+"/offers",a.token);
    const found=offers.find(o=>!id||o.order_id===id);
    if(found)return found;
    await pause(600);
  }
  throw Error("No offer within the test window");
}
async function accept(id){
  const offer=await waitFor(id);
  await post(path(a)+"/offers/"+offer.offer_id+"/accept",{},200,a.token);
}
const cancel=id=>post("/orders/"+id+"/status",{status:"CANCELLED",reason:"Bonus check cleanup"},200,restaurant.token);
try{
  await ping();
  const far=await prepare(0.012),close=await prepare(0.009);
  await change(far,"READY",restaurant.token);
  await accept(far);
  await change(close,"READY",restaurant.token);
  await accept(close);
  const {routes}=await route();
  assert.equal(routes.length,1);
  assert.equal(routes[0].batched,true);
  assert.deepEqual(routes[0].stops.map(s=>s.type),["PICKUP","DROP_OFF","DROP_OFF"]);
  assert.deepEqual(routes[0].stops.slice(1).map(s=>s.order_id),[close,far]);
  const denied=await request(base+path(a)+"/route",{headers:{authorization:"Bearer "+customer},signal:AbortSignal.timeout(10000)});
  assert.equal(denied.status,403);
  for(const id of [close,far])await change(id,"PICKED_UP",a.token);
  for(const id of [close,far]){
    await change(id,"DELIVERED",a.token);
    open.delete(id);
  }
  assert.deepEqual((await route()).routes,[]);
  console.log("PASS: shared pickup, nearer drop first, customer denied, route cleared");
  await move(near.lat+0.055);
  const surge=[];
  for(let i=0;i<3;i++)surge.push(await prepare(0.01));
  await move(near.lat+0.055);
  // Negative control. With two ready orders a rider outside 5 km should see no offer.
  for(const id of surge.slice(0,2))await change(id,"READY",restaurant.token);
  for(let i=0;i<5;i++){
    await pause(800);
    const {offers}=await get(path(a)+"/offers",a.token);
    assert.deepEqual(offers,[],"Distant rider received an offer before surge");
  }
  await change(surge[2],"READY",restaurant.token);
  const extra=await waitFor(null);
  assert.ok(surge.includes(extra.order_id));
  console.log("PASS: no offer observed at 6.1 km with two READY orders, offer observed with three");
  for(const id of surge){await cancel(id);open.delete(id);}
  const [probe]=(await post("/eval/actors",{customers:0,restaurants:0,riders:1,near},200)).riders;
  const req=()=>request(base+path(probe)+"/location",{method:"POST",headers:{"content-type":"application/json",
    authorization:"Bearer "+probe.token},body:JSON.stringify(near),signal:AbortSignal.timeout(15000)});
  const first=await req();
  assert.equal(first.status,200);
  assert.equal(first.headers.get("x-ratelimit-limit"),"60");
  let left=Number(first.headers.get("x-ratelimit-remaining"));
  assert.equal(left,59);
  await first.text();
  while(left>0){
    const count=Math.min(left,6);
    const group=await Promise.all(Array.from({length:count},req));
    for(const res of group){assert.equal(res.status,200);await res.text();}
    left-=count;
  }
  const limited=await req();
  assert.equal(limited.status,429);
  assert.ok(Number(limited.headers.get("retry-after"))>0);
  assert.equal((await limited.json()).error.code,"RATE_LIMITED");
  assert.deepEqual((await get(path(probe)+"/route",probe.token)).routes,[]);
  await move(near.lat+0.055);
  console.log("PASS: GPS 61 returned 429 with Retry-After, route and second rider GPS still accessible");
}finally{
  for(const id of open){
    try{
      const o=await get("/orders/"+id,customer);
      if(o.status==="PICKED_UP")await change(id,"DELIVERED",a.token);
      else if(o.status!=="DELIVERED"&&o.status!=="CANCELLED")await cancel(id);
    }catch{console.warn("Cleanup incomplete for a synthetic order");process.exitCode=1;}
  }
}
