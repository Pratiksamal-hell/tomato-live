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
const actors=await post("/eval/actors",{customers:1,restaurants:1,riders:2,rider_capacity:1,near},200);
const [a,b]=actors.riders;
const [restaurant]=actors.restaurants;
const customer=actors.customers[0].token;
const path=r=>"/riders/"+r.id;
const ping=()=>Promise.all([a,b].map((r,i)=>post(path(r)+"/location",{...near,lat:near.lat+i*0.005},200,r.token)));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function get(route,token){
  const res=await fetch(base+route,{headers:{authorization:"Bearer "+token},signal:AbortSignal.timeout(15000)});
  assert.equal(res.status,200,route);
  return res.json();
}
const change=(id,status,token)=>post("/orders/"+id+"/status",{status},200,token);
const open=new Set();
async function prepare(){
  const {id}=await post("/orders",{restaurant_id:restaurant.id,total:450,delivery_location:near},201,customer,{"Idempotency-Key":randomUUID()});
  open.add(id);
  const event={id:randomUUID(),type:"payment.succeeded",data:{order_id:id,amount:450}};
  const t=Math.floor(Date.now()/1000);
  const mac=createHmac("sha256",secret).update(t+"."+JSON.stringify(event)).digest("hex");
  await post("/payments/webhook",event,200,undefined,{"X-Signature":"t="+t+",v1="+mac});
  await change(id,"ACCEPTED",restaurant.token);
  return id;
}
async function waitOffer(r,ids,limit=20000){
  const end=Date.now()+limit;
  do{
    const {offers}=await get(path(r)+"/offers",r.token);
    assert.ok(offers.length<=1,"capacity exceeded");
    const found=offers.find(o=>ids.includes(o.order_id));
    if(found){
      console.log("Offer received by rider",r===a?"A":"B","after",Date.now()+limit-end,"ms");
      return found;
    }
    if(pingError)throw pingError;
    await pause(800);
  }while(Date.now()<end);
  throw Error("Rider "+(r===a?"A":"B")+" received no matching offer within "+limit/1000+"s. Check [dispatch] in the server terminal.");
}
const accept=(r,o)=>fetch(base+path(r)+"/offers/"+o.offer_id+"/accept",{
  method:"POST",headers:{authorization:"Bearer "+r.token},signal:AbortSignal.timeout(20000)
}).then(res=>res.status);
async function finish(r,o){
  const id=o.order_id;
  assert.equal((await get("/orders/"+id,customer)).rider_id,r.id);
  await change(id,"PICKED_UP",r.token);
  await change(id,"DELIVERED",r.token);
  open.delete(id);
}
await ping();
let pingError;
const timer=setInterval(()=>ping().catch(e=>{pingError=e;}),5000);
try{
  const ids=await Promise.all([prepare(),prepare()]);
  await Promise.all(ids.map(id=>change(id,"READY",restaurant.token)));
  console.log("Both orders READY. Waiting for two initial offers...");
  const results=await Promise.allSettled([waitOffer(a,ids),waitOffer(b,ids)]);
  for(const result of results)if(result.status==="rejected")console.error(result.reason.message);
  if(results.some(result=>result.status==="rejected"))throw Error("Initial offer check failed");
  const [x,y]=results.map(result=>result.value);
  assert.notEqual(x.order_id,y.order_id);
  assert.deepEqual((await Promise.all([accept(a,x),accept(a,x)])).sort(),[200,409]);
  assert.equal(await accept(b,y),200);
  await Promise.all([finish(a,x),finish(b,y)]);
  console.log("PASS: two simultaneous orders, distinct capacity-one riders, duplicate acceptance rejected and both delivered");
  const id=await prepare();
  await change(id,"READY",restaurant.token);
  const first=await waitOffer(a,[id]);
  console.log("Nearest rider received the offer. Waiting for the 30-second timeout...");
  const second=await waitOffer(b,[id],50000);
  assert.equal(await accept(a,first),409);
  assert.equal(await accept(b,second),200);
  await finish(b,second);
  if(pingError)throw pingError;
  console.log("PASS: next rider offered, late acceptance denied, replacement delivered");
}finally{
  clearInterval(timer);
  for(const id of open)await post("/orders/"+id+"/status",{status:"CANCELLED",reason:"Dispatch check cleanup"},200,restaurant.token).catch(()=>console.warn("Review test order",id));
}
