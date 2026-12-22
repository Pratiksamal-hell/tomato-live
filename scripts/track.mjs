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
const controller=new AbortController();
const deadline=setTimeout(()=>controller.abort(),90000);
try{
  await ping();
  const id=await prepare();
  const url=base+"/orders/"+id+"/track";
  const subscribe=token=>fetch(url,{headers:{Accept:"text/event-stream",Authorization:"Bearer "+token},signal:controller.signal});
  assert.equal((await subscribe(actors.customers[1].token)).status,403);
  assert.equal((await subscribe(a.token)).status,403);
  const stream=await subscribe(customer);
  assert.equal(stream.status,200);
  assert.match(stream.headers.get("content-type"),/^text\/event-stream/);
  const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer="";
  async function next(match){
    for(;;){
      const boundary=buffer.indexOf("\n\n");
      if(boundary<0){
        const {done,value}=await reader.read();
        if(done)throw Error("Stream closed before expected event");
        buffer+=value;continue;
      }
      const frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);
      if(!frame.startsWith("data: "))continue;
      const data=JSON.parse(frame.slice(6));
      assert.equal(data.order_id,id);
      if(match(data))return data;
    }
  }
  await next(d=>d.status==="ACCEPTED" && d.eta_seconds===null);
  console.log("PASS: owner connected, other customer and rider denied");
  await ping();
  await change(id,"READY",restaurant.token);
  await next(d=>d.status==="READY");
  let offer;
  for(let i=0;i<20 && !offer;i++){
    offer=(await get(path(a)+"/offers",a.token)).offers.find(o=>o.order_id===id);
    if(!offer)await pause(700);
  }
  assert.ok(offer,"No dispatch offer received");
  await post(path(a)+"/offers/"+offer.offer_id+"/accept",{},200,a.token);
  await next(d=>d.rider_id===a.id && d.rider_location && d.eta_seconds>0);
  await change(id,"PICKED_UP",a.token);
  const first=await next(d=>d.status==="PICKED_UP" && d.eta_seconds>0);
  await post(path(a)+"/location",{...near,lat:near.lat+0.02},200,a.token);
  const moved=await next(d=>d.rider_location?.lat>near.lat+0.019);
  assert.ok(moved.eta_seconds>0 && moved.eta_seconds<first.eta_seconds);
  console.log("PASS: rider movement updated ETA from",first.eta_seconds,"to",moved.eta_seconds,"seconds");
  await change(id,"DELIVERED",a.token);
  open.delete(id);
  const final=await next(d=>d.status==="DELIVERED");
  assert.equal(final.eta_seconds,0);
  assert.equal(final.rider_location,null);
  assert.equal((await reader.read()).done,true);
  console.log("PASS: delivered, location cleared and stream closed");
}finally{
  controller.abort();clearTimeout(deadline);
  for(const id of open)await post("/orders/"+id+"/status",{status:"CANCELLED",reason:"Tracking check cleanup"},200,restaurant.token).catch(()=>console.warn("Review test order",id));
}
