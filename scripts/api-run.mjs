import {randomUUID,createHmac} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {writeFile} from "node:fs/promises";
import {plan,stats,events,Audit,passed,gpsBreakdown,responseBreakdown} from "./api-audit.mjs";

const {base,name,orders,riders,window}=plan(process.argv.slice(2));
console.log("Profile",name,"| Target",base,"| Orders",orders,"| Riders",riders);
const secret=orders===0?undefined:base.startsWith("https:")?process.env.RENDER_PAYMENT_WEBHOOK_SECRET:process.env.PAYMENT_WEBHOOK_SECRET;
if(orders>0 && !secret)throw Error("Missing signing secret. See docs/api-benchmark.md");
const now=()=>performance.now();
const sessionStart=now();
const samples=new Map(),jobs=new Map(),audit=new Audit(),inflight=new Set(),seen=new Set();
const errors={},checks={},latencies=[];
const gpsRounds=[],gpsPairs=[];
const responsePairs={gps:[],offers:[]};
const gpsConcurrency=50;
function recordGps(headers,ms,round,stages){

  const timing=headers.get("server-timing")??"";
  const match=/^auth;dur=([0-9.]+), *location;dur=([0-9.]+)$/.exec(timing);
  gpsPairs.push({ms,authMs:match?Number(match[1]):null,locationMs:match?Number(match[2]):null});
  if(ms<round.slowestMs)return;
  round.slowestMs=ms;
  round.headersMs=Math.round(stages.headersMs);
  round.bodyMs=Math.round(stages.bodyMs);
  round.authMs=match?Number(match[1]):null;
  round.locationMs=match?Number(match[2]):null;
}
const report={profile:name,target:base,orders,riders,checks,errors,runStartUtc:new Date().toISOString()};
let started,ready=0,delivered=0,confirmed=0,pings=0,rounds=0,lastConfirmedMs=0;
let running=true,raced=false,progress;
const elapsed=()=>now()-started;
const error=k=>errors[k]=(errors[k]??0)+1;
const failure=(key)=>{throw new Error(key)};
function must(ok,key){if(!ok)failure(key);}
function reason(e){
  return /^[a-zA-Z]+(?:[.][a-zA-Z0-9]+)?$/.test(e?.message??"")?e.message:"unexpected";
}
async function call(label,path,who,body,expected=200,extra={},round=null){
  const start=now();
  if(!samples.has(label))samples.set(label,[]);
  const headers={...extra};
  if(who)headers.authorization="Bearer "+who.token;
  if(body!==undefined)headers["content-type"]="application/json";
  try{
    const res=await fetch(base+path,{headers,method:body===undefined?"GET":"POST",
      body:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(label==="health"?60000:15000)});
    const received=now();
    const data=await res.json().catch(()=>null);
    const finished=now();
    if(Object.hasOwn(responsePairs,label)){
      const stages={headersMs:received-start,bodyMs:finished-received};
      responsePairs[label].push(stages);
      if(round)recordGps(res.headers,Math.ceil(finished-start),round,stages);
    }
    if(!(Array.isArray(expected)?expected:[expected]).includes(res.status))failure(label+"."+res.status);
    must(data!==null,label+".json");
    return {data,status:res.status};
  }catch(e){
    if(e.message?.startsWith(label+"."))throw e;
    failure(label+(e.name==="TimeoutError"?".timeout":".network"));
  }finally{samples.get(label).push(now()-start);}
}
async function pool(items,width,fn,stop=()=>false){
  let cursor=0;
  await Promise.allSettled(Array.from({length:Math.min(width,items.length)},async()=>{
    while(cursor<items.length && !stop()){
      const i=cursor++;
      try{await fn(items[i],i);}catch(e){error(reason(e));}
    }
  }));
}
const near={lat:12+Math.random()*12,lng:73+Math.random()*11};
const route=r=>"/api/riders/"+r.id;
const order=id=>"/api/orders/"+id;
async function change(j,status,actor){
  const {data}=await call(status,order(j.id)+"/status",actor,{status});
  must(data.id===j.id&&data.status===status,"change.invalid");
}
async function create(i,actors){
  await sleep(Math.max(0,window*i/orders-elapsed()));
  if(!running||elapsed()>=120000||Object.keys(errors).length)return;
  const shop=actors.restaurants[i%2],customer=actors.customers[i%actors.customers.length];
  const b={restaurant_id:shop.id,total:450,delivery_location:{...near,lat:near.lat+.025}};
  const headers={"Idempotency-Key":randomUUID()};
  const place=()=>call("create","/api/orders",customer,b,201,headers);
  const {data}=await place();
  const id=data.id;
  must(typeof id==="string"&&!jobs.has(id),"create.duplicate");
  const j={id,shop,customer,sample:i===0};
  jobs.set(id,j);
  must(data.status==="PLACED"&&data.total===450,"create.invalid");
  if(j.sample){
    must((await place()).data.id===id,"idempotency");
    checks.idempotency=true;
  }
  const event={id:randomUUID(),type:"payment.succeeded",data:{order_id:id,amount:450}};
  const t=Math.floor(Date.now()/1000);
  const mac=createHmac("sha256",secret).update(t+"."+JSON.stringify(event)).digest("hex");
  const pay=code=>call("payment","/api/payments/webhook",null,event,code,{"X-Signature":"t="+t+",v1="+mac});
  must((await pay(200)).data.received===true,"payment.invalid");
  if(j.sample){
    must((await pay(409)).data.error?.code==="EVENT_REPLAY","replay");
    checks.paymentReplay=true;
  }
  await change(j,"ACCEPTED",shop);
  j.readyRequest=now();
  await change(j,"READY",shop);
  ready++;
}
async function tracking(j,r){
  const streamStart=now();
  samples.set("SSEheaders",[]);
  const res=await fetch(base+order(j.id)+"/track",{headers:{authorization:"Bearer "+j.customer.token,
    accept:"text/event-stream"},redirect:"error",signal:AbortSignal.timeout(20000)});
  samples.get("SSEheaders").push(now()-streamStart);
  must(res.ok&&res.headers.get("content-type")?.startsWith("text/event-stream"),"SSE.headers");
  const stream=events(res.body);
  try{
    while(true){
      const {done,value:d}=await stream.next();
      if(done)failure("SSE.earlyClose");
      must(d.order_id===j.id&&d.rider_id===r.id&&d.status==="PICKED_UP","SSE.owner");
      if(!d.rider_location||!(d.eta_seconds>0))continue;
      must(Number.isFinite(d.rider_location.lat)&&Number.isFinite(d.rider_location.lng)&&
        d.eta_minutes===Math.max(1,Math.round(d.eta_seconds/60)),"SSE.eta");
      const {data}=await call("support","/api/support/ask",j.customer,{order_id:j.id,question:"Where is my order?"});
      must(data.order_id===j.id&&data.status===d.status&&data.tools_called?.includes("get_order")&&
        data.tools_called.includes("get_tracking")&&data.eta_minutes>0,"support.invalid");
      must(typeof data.answer==="string"&&data.answer.includes("picked up"),"support.answer");
      checks.support=true;
      return stream;
    }
  }catch(e){await stream.return();throw e;}
}
async function fulfill(j,r,o){
  const accept=()=>call("accept",route(r)+"/offers/"+o.offer_id+"/accept",r,{},[200,409]);
  const race=!raced;raced=true;
  const attempts=await Promise.allSettled(race?[accept(),accept()]:[accept()]);
  const results=attempts.filter(x=>x.status==="fulfilled").map(x=>x.value);
  const wins=results.filter(x=>x.status===200);
  for(const win of wins){
    j.rider=r;
    audit.accept(r,j.id);
    must(win.data.order_id===j.id&&win.data.rider_id===r.id&&win.data.offer_id===o.offer_id,"accept.identity");
  }
  for(const attempt of attempts)if(attempt.status==="rejected")throw attempt.reason;
  must(wins.length===1,"accept.count");
  if(race)checks.acceptRace=true;
  await change(j,"PICKED_UP",r);
  const stream=j.sample?await tracking(j,r):null;
  try{
    await sleep(1200);
    audit.release(r,j.id);
    await change(j,"DELIVERED",r);
    j.done=true;delivered++;
    const {data}=await call("confirm",order(j.id),j.customer);
    must(data.status==="DELIVERED"&&data.rider_id===r.id&&data.id===j.id,"confirm.invalid");
    confirmed++;lastConfirmedMs=elapsed();
    if(stream){
      let closed=false;
      for await(const d of stream){
        must(d.order_id===j.id&&!closed,"SSE.final");
        if(d.status==="DELIVERED"){
          must(d.eta_seconds===0&&d.rider_id===null&&d.rider_location===null,"SSE.privacy");
          closed=true;
        }
      }
      must(closed,"SSE.missing");checks.tracking=true;
    }
  }finally{await stream?.return();}
}
async function poll(r){
  const prior=audit.pollStart(r.id);
  const {data}=await call("offers",route(r)+"/offers",r);
  must(Array.isArray(data.offers),"offers.invalid");
  audit.poll(r,prior,data.offers);
  for(const o of data.offers){
    const j=jobs.get(o.order_id);
    if(!j||!j.readyRequest){error("offers.foreign");continue;}
    must(typeof o.offer_id==="string"&&o.offer_id.length>0,"offers.invalid");
    if(seen.has(o.offer_id))continue;
    seen.add(o.offer_id);
    if(j.offered){error("offers.repeated");continue;}
    j.offered=true;
    latencies.push(now()-j.readyRequest);
    const task=fulfill(j,r,o).catch(e=>error(reason(e))).finally(()=>inflight.delete(task));
    inflight.add(task);
  }
}
async function main(){
  const health=await call("health","/health");
  must(health.data.status==="ok","health.invalid");
  const probe=await call("ready","/ready");
  must(probe.data.postgres===true&&probe.data.redis===true,"ready.invalid");
  const {data:a}=await call("actors","/api/eval/actors",null,{near,riders,customers:10,restaurants:2,rider_capacity:2});
  must(a.riders.length===riders&&a.riders.every(r=>r.capacity===2)&&a.customers.length===10&&a.restaurants.length===2,"actors.invalid");
  const actors=[...a.riders,...a.customers,...a.restaurants];
  must(actors.every(x=>typeof x.token==="string"&&x.token.length&&typeof x.id==="string"&&x.id.length)
    &&new Set(actors.map(x=>x.id)).size===actors.length,"actors.identity");
  async function gps(){
    const n=rounds++;
    const begin=now();
    const round={round:n+1,slowestMs:0,authMs:null,locationMs:null};
    gpsRounds.push(round);
    round.startUtc=new Date().toISOString();
    await pool(a.riders,gpsConcurrency,async(r,i)=>{
      const angle=i*2.4+n*.05, radius=.002+(i%20)*.0007;
      await call("gps",route(r)+"/location",r,{lat:near.lat+radius*Math.cos(angle),lng:near.lng+radius*Math.sin(angle)},200,{},round);
      pings++;
    });
    round.durationMs=Math.ceil(now()-begin);
    if(name==="gps")console.log("GPS round",n+1,"| ms",round.durationMs,"| cumulative pings",pings);
    if(round.durationMs>5000 && !errors["gps.overrun"])error("gps.overrun");
  }
  report.gpsStartUtc=new Date().toISOString();
  report.maxConcurrentGps=gpsConcurrency;
  const initial=now();
  await gps();
  if(pings!==riders || Object.keys(errors).length)return;
  if(name==="gps"){
    for(let i=1;i<3;i++){
      await sleep(Math.max(0,initial+5000*i-now()));
      await gps();
      if(Object.keys(errors).length)break;
    }
    return;
  }
  started=now();report.workloadStartUtc=new Date().toISOString();report.setupMs=Math.ceil(started-sessionStart);
  const producer=pool(Array.from({length:orders},(_,i)=>i),12,i=>create(i,a),()=>!running||elapsed()>=120000||Object.keys(errors).length>0);
  progress=setInterval(()=>console.log(Math.round(elapsed()/1000)+"s",{ready,delivered,confirmed,pings,errors}),15000);
  let moving=null;
  let timer;
  function tick(){
    if(moving){error("gps.overrun");return;}
    moving=gps().finally(()=>{moving=null;});
    timer=setTimeout(tick,Math.max(0,initial+rounds*5000-now()));
  }
  timer=setTimeout(tick,Math.max(0,initial+5000-now()));
  try{
    while(elapsed()<120000&&confirmed<orders&&!Object.keys(errors).length){
      const start=now();
      if(ready>0)await pool(a.riders,10,poll);
      if(confirmed<orders)await sleep(Math.max(100,(riders>10?3000:750)-(now()-start)));
    }
  }finally{
    running=false;clearTimeout(timer);clearInterval(progress);
    await producer;await moving;await Promise.allSettled([...inflight]);
    await pool([...jobs.values()].filter(j=>!j.done),4,async j=>{
      const {data}=await call("cleanup",order(j.id),j.customer);
      if(data.status==="PICKED_UP"&&j.rider)await change(j,"DELIVERED",j.rider);
      else if(!["DELIVERED","CANCELLED"].includes(data.status))
        await call("cleanup",order(j.id)+"/status",j.shop,{status:"CANCELLED",reason:"API check ended"});
    });
  }
}
try{await main();}catch(e){error(reason(e));}
const gpsTiming=gpsBreakdown(gpsPairs);
report.finishedUtc=new Date().toISOString();
if(["gps","large","benchmark"].includes(name)&&gpsTiming.missing)error("gps.timingMissing");
Object.assign(report,{created:jobs.size,ready,assignments:audit.accepted.size,delivered,confirmed,
  lastConfirmedMs:Math.ceil(lastConfirmedMs),pings,rounds,gpsRounds,duplicateOrders:audit.duplicates.size,
  overCapacityRiders:audit.over.size,firstObservedOfferMs:stats(latencies),
  gpsTiming,
  httpTiming:Object.fromEntries(Object.entries(responsePairs).map(([label,pairs])=>[label,responseBreakdown(pairs)])),
  totalWallMs:Math.ceil(now()-sessionStart),
  requestCount:[...samples.values()].reduce((n,a)=>n+a.length,0),
  requestMs:Object.fromEntries([...samples].map(([k,v])=>[k,stats(v)]))});
report.pass=passed(report);
const filename="api-report-"+Date.now()+".json";
await writeFile(filename,JSON.stringify(report,null,2),{flag:"wx"});
console.log(JSON.stringify(report,null,2),filename);
if(!report.pass)process.exitCode=1;
