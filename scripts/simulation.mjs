import {createHmac,randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";

const profiles={
  smoke:{riders:6,orders:12,window:6000},
  demo:{riders:100,orders:200,window:90000},
  benchmark:{riders:100,orders:300,window:100000}
};
export function percentile(values,p){
  if(!values.length)return null;
  return Math.round([...values].sort((a,b)=>a-b)[Math.ceil(values.length*p)-1]);
}
export function overlaps(intervals,limit){
  const events=intervals.flatMap(([start,end])=>end>start?[[start,1],[end,-1]]:[]);
  events.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  let n=0;
  return events.some(([,delta])=>(n+=delta)>limit);
}
async function parallel(items,n,fn){
  let index=0;
  await Promise.all(Array.from({length:Math.min(n,items.length)},async()=>{
    while(index<items.length){const i=index++;await fn(items[i],i);}
  }));
}
const base="http://127.0.0.1:3000/api";
async function call(path,token,data,status=200,extra={}){
  const headers={...extra};
  if(token)headers.authorization="Bearer "+token;
  if(data)headers["content-type"]="application/json";
  const response=await fetch(base+path,{headers,method:data?"POST":"GET",body:JSON.stringify(data),
    signal:AbortSignal.timeout(20000),redirect:"error"});
  const body=await response.json();
  if(response.status!==status)throw Error("HTTP "+response.status+" "+(body.error?.code??"unexpected response"));
  return body;
}

export async function simulate(db,profile,secret){
  if(!Object.hasOwn(profiles,profile)||!secret)throw Error("Check profile and local payment configuration");
  const {orders,riders,window}=profiles[profile];
  const near={lat:12+Math.random()*12,lng:73+Math.random()*11};
  const actors=await call("/eval/actors",null,{near,riders,customers:10,restaurants:2,rider_capacity:2});
  const drivers=new Map(actors.riders.map(r=>[r.id,r]));
  const jobs=new Map(),busy=new Set(),inflight=new Set(),errors={};
  let pings=0,rounds=0,delivered=0,ready=0,lastReady=0,lastDelivery=0,replay=false,stop=false;
  function error(stage,e){
    const reason=/^HTTP [0-9]+ [A-Z_]+$/.test(e?.message)?e.message:"failed";
    const k=stage+" "+reason;errors[k]=(errors[k]??0)+1;
  }
  async function move(){
    const round=rounds++;
    await parallel(actors.riders,12,async(r,i)=>{
      const angle=i*2.4+round*0.04;
      const radius=0.002+(i%20)*0.0007;
      try{
        await call("/riders/"+r.id+"/location",r.token,{lat:near.lat+radius*Math.cos(angle),lng:near.lng+radius*Math.sin(angle)});
        pings++;
      }catch(e){error("ping",e);}
    });
  }
  await move();
  if(pings!==riders)throw Error("Initial GPS round failed. Check the server and Redis.");
  const start=performance.now();
  const elapsed=()=>Math.round(performance.now()-start);
  const change=(id,status,token)=>call("/orders/"+id+"/status",token,{status});
  async function create(i){
    await sleep(Math.max(0,window*i/orders-elapsed()));
    if(stop)return;
    const restaurant=actors.restaurants[i%2],customer=actors.customers[i%10];
    let stage="create";
    try{
      const {id}=await call("/orders",customer.token,{restaurant_id:restaurant.id,total:450,
        delivery_location:{lat:near.lat+0.01,lng:near.lng+0.01}},201,{"Idempotency-Key":randomUUID()});
      jobs.set(id,{restaurant});
      stage="payment";
      const event={id:randomUUID(),type:"payment.succeeded",data:{order_id:id,amount:450}};
      const t=Math.floor(Date.now()/1000);
      const mac=createHmac("sha256",secret).update(t+"."+JSON.stringify(event)).digest("hex");
      await call("/payments/webhook",null,event,200,{"X-Signature":"t="+t+",v1="+mac});
      stage="restaurant";
      await change(id,"ACCEPTED",restaurant.token);
      await change(id,"READY",restaurant.token);
      ready++;lastReady=elapsed();
    }catch(e){error(stage,e);}
  }
  async function fulfill(o){
    const rider=drivers.get(o.rider_id);
    if(!rider){error("unexpected rider");return;}
    const path="/riders/"+rider.id+"/offers";
    const {offers}=await call(path,rider.token);
    if(!offers.some(x=>x.offer_id===o.id && x.order_id===o.order_id))throw Error("offer unavailable");
    const accept=()=>call(path+"/"+o.id+"/accept",rider.token,{});
    if(!replay){
      replay=true;
      const tries=await Promise.allSettled([accept(),accept()]);
      if(tries.filter(x=>x.status==="fulfilled").length!==1||
         !tries.some(x=>x.status==="rejected"&&x.reason.message.startsWith("HTTP 409 ")))error("acceptance race");
      if(!tries.some(x=>x.status==="fulfilled"))return;
    }else await accept();
    jobs.get(o.order_id).rider=rider;
    await change(o.order_id,"PICKED_UP",rider.token);
    await sleep(1200);
    await change(o.order_id,"DELIVERED",rider.token);
    jobs.get(o.order_id).done=true;
    delivered++;lastDelivery=elapsed();
  }
  let moving=false;
  const gps=setInterval(()=>{
    if(moving||stop)return;
    moving=true;move().catch(e=>error("movement",e)).finally(()=>{moving=false;});
  },5000);
  const progress=setInterval(()=>console.log(Math.round(elapsed()/1000)+"s",{ready,delivered,pings}),15000);
  let finished=false;
  const producer=parallel(Array.from({length:orders},(_,i)=>i),12,create).finally(()=>{finished=true;});
  try{
    while(elapsed()<window+60000 && !(finished && delivered===ready && !inflight.size)){
      const ids=[...jobs.keys()].filter(id=>!jobs.get(id).done);
      if(ids.length){
        const {rows}=await db.query(`SELECT id,order_id,rider_id FROM dispatch_offers
          WHERE order_id=ANY($1::uuid[]) AND status='PENDING' AND expires_at>clock_timestamp()
          ORDER BY expires_at`,[ids]);
        for(const o of rows){
          if(busy.has(o.id)||inflight.size>=16)continue;
          busy.add(o.id);
          const task=fulfill(o).catch(e=>error("fulfill",e)).finally(()=>inflight.delete(task));
          inflight.add(task);
        }
      }
      await sleep(450);
    }
  }finally{
    stop=true;clearInterval(gps);clearInterval(progress);
    await producer;await Promise.allSettled([...inflight]);
    while(moving)await sleep(100);
    for(const [id,job] of jobs){
      if(job.done)continue;
      try{
        const {status}=await call("/orders/"+id,job.restaurant.token);
        if(status==="PICKED_UP"&&job.rider)await change(id,"DELIVERED",job.rider.token);
        else if(!["DELIVERED","CANCELLED"].includes(status))
          await call("/orders/"+id+"/status",job.restaurant.token,{status:"CANCELLED",reason:"Simulator cleanup"});
      }catch(e){error("cleanup",e);}
    }
  }
  const report=await audit(db,[...jobs.keys()]);
  const withinBudget=lastReady<=120000 && lastDelivery<=120000;
  const pass=ready===orders&&delivered===orders&&report.assignments===orders&&report.offered===orders&&
    report.duplicateOrders===0&&report.overCapacityRiders===0&&replay&&withinBudget&&
    !Object.keys(errors).length&&rounds>=2;
  console.log(JSON.stringify({profile,orders,riders,created:jobs.size,ready,delivered,pings,rounds,
    lastReadyMs:lastReady,lastDeliveryMs:lastDelivery,...report,errors,pass},null,2));
  if(!pass)throw Error("Simulation failed. Inspect counts and timings above.");
}

async function audit(db,ids){
  const {rows}=await db.query(`SELECT d.order_id,d.rider_id,r.capacity,a.id AS assignment,
    extract(epoch FROM d.created_at-o.ready_at)*1000 AS latency,
    extract(epoch FROM d.created_at)*1000000 AS start_us,
    extract(epoch FROM CASE WHEN a.id IS NOT NULL THEN coalesce(a.ended_at,clock_timestamp())
      ELSE least(d.expires_at,coalesce(d.responded_at,clock_timestamp())) END)*1000000 AS end_us
    FROM dispatch_offers d JOIN orders o ON o.id=d.order_id JOIN riders r ON r.id=d.rider_id
    LEFT JOIN assignments a ON a.offer_id=d.id WHERE d.order_id=ANY($1::uuid[])`,[ids]);
  const first=new Map(),slots=new Map(),counts=new Map();
  let assignments=0;
  for(const row of rows){
    const {order_id:id,rider_id:r}=row;
    first.set(id,Math.min(first.get(id)??Infinity,Number(row.latency)));
    if(row.assignment){assignments++;counts.set(id,(counts.get(id)??0)+1);}
    if(!slots.has(r))slots.set(r,{limit:row.capacity,intervals:[]});
    slots.get(r).intervals.push([Number(row.start_us),Number(row.end_us)]);
  }
  const latencies=[...first.values()];
  return {assignments,offered:first.size,duplicateOrders:[...counts.values()].filter(n=>n>1).length,
    overCapacityRiders:[...slots.values()].filter(s=>overlaps(s.intervals,s.limit)).length,
    firstOfferMs:{p50:percentile(latencies,0.5),p95:percentile(latencies,0.95),max:percentile(latencies,1)}};
}
