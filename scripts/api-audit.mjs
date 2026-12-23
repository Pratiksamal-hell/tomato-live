// All times in milliseconds. No application, SQL or Redis imports.
export const profiles={
  gps:{orders:0,riders:100,window:0},
  smoke:{orders:12,riders:6,window:6000},
  intermediate:{orders:50,riders:25,window:25000},
  medium:{orders:100,riders:50,window:50000},
  large:{orders:200,riders:75,window:100000},
  demo:{orders:200,riders:100,window:90000},
  benchmark:{orders:300,riders:100,window:100000}
};
export function plan(args){
  const [name,mode]=args;
  if(!Object.hasOwn(profiles,name)||args.length>2||(mode!==undefined&&mode!=="--render"))
    throw Error("Use gps, smoke, intermediate, medium, large, demo or benchmark with optional --render");
  if(mode && !["gps","smoke","intermediate","medium","large","benchmark"].includes(name))throw Error("Hosted runs are limited to gps, smoke, intermediate, medium, large and benchmark");
  return {...profiles[name],name,base:mode?"https://tomato-live-2wor.onrender.com":"http://127.0.0.1:3000"};
}
export function stats(ms){
  if(!ms.length)return null;
  const a=[...ms].sort((a,b)=>a-b);
  const q=p=>Math.round(a[Math.ceil(p*a.length)-1]);
  return {count:a.length,p50:q(.5),p95:q(.95),p99:q(.99),max:q(1)};
}
export class Audit{
  accepted=new Map();
  duplicates=new Set();
  over=new Set();
  observed=new Map();
  active=new Map();
  // At poll start count only confirmed assignments for which delivery has not started.
  // A GET and a write may cross in flight. Use distinct order IDs to avoid double counting.
  pollStart(id){return new Set(this.active.get(id));}
  poll(rider,prior,offers){
    const slots=new Set(prior);
    for(const o of offers){
      slots.add(o.order_id);
      const previous=this.observed.get(o.order_id);
      if(previous && previous!==rider.id)this.duplicates.add(o.order_id);
      this.observed.set(o.order_id,rider.id);
    }
    if(slots.size>rider.capacity)this.over.add(rider.id);
  }
  accept(rider,id){
    if(this.accepted.has(id))this.duplicates.add(id);
    this.accepted.set(id,rider.id);
    if(!this.active.has(rider.id))this.active.set(rider.id,new Set());
    const slots=this.active.get(rider.id);
    slots.add(id);
    if(slots.size>rider.capacity)this.over.add(rider.id);
  }
  release(rider,id){this.active.get(rider.id)?.delete(id);}
}
export async function* events(stream){
  let buffer="";
  for await(const text of stream.pipeThrough(new TextDecoderStream())){
    buffer=(buffer+text).replaceAll("\r\n","\n");
    if(buffer.length>65536)throw Error("oversize");
    for(let i;(i=buffer.indexOf("\n\n"))>=0;){
      const frame=buffer.slice(0,i);
      buffer=buffer.slice(i+2);
      const lines=frame.split("\n").filter(l=>l.startsWith("data:"));
      if(lines.length)yield JSON.parse(lines.map(l=>l.slice(5)).join("\n"));
    }
  }
  if(buffer.trim())throw Error("truncated");
}
export function passed(r){
  if(r.gpsRounds?.some(round=>round.durationMs>5000))return false;
  if(r.profile==="gps")return r.orders===0 && r.riders===100 && r.rounds===3 &&
    r.gpsRounds?.length===3 && r.gpsRounds.every(x=>Number.isFinite(x.durationMs)&&x.durationMs>=0) &&
    r.pings===300 && r.created===0 && r.requestCount===303 &&
    r.gpsTiming?.measured===300 && r.gpsTiming.missing===0 && !Object.keys(r.errors).length;
  if(["large","benchmark"].includes(r.profile) && !(r.orders===profiles[r.profile].orders && r.riders===profiles[r.profile].riders &&
    Array.isArray(r.gpsRounds) && r.gpsRounds.length===r.rounds && r.gpsRounds.every(x=>Number.isFinite(x.durationMs)&&x.durationMs>=0) &&
    Number.isSafeInteger(r.pings) && r.gpsTiming?.measured===r.pings && r.gpsTiming?.missing===0))return false;
  return r.created===r.orders && r.ready===r.orders && r.assignments===r.orders &&
    r.delivered===r.orders && r.confirmed===r.orders && r.firstObservedOfferMs?.count===r.orders &&
    r.lastConfirmedMs>0 && r.lastConfirmedMs<=120000 && r.rounds>=2 &&
    r.pings===r.rounds*r.riders && !r.duplicateOrders && !r.overCapacityRiders &&
    ["idempotency","paymentReplay","acceptRace","support","tracking"].every(k=>r.checks[k]===true) &&
    !Object.keys(r.errors).length;
}

// Client-side stages are paired within one HTTP response attempt that received headers.
export function responseBreakdown(pairs){
  return {count:pairs.length,headersMs:stats(pairs.map(p=>p.headersMs)),bodyMs:stats(pairs.map(p=>p.bodyMs))};
}

// Use paired measurements. Subtracting the percentiles of different requests is invalid.
export function gpsBreakdown(pairs){
  const measured=pairs.filter(p=>Number.isFinite(p.authMs)&&Number.isFinite(p.locationMs));
  return {measured:measured.length,missing:pairs.length-measured.length,
    authMs:stats(measured.map(p=>p.authMs)),
    locationMs:stats(measured.map(p=>p.locationMs)),
    outsideHandlerMs:stats(measured.map(p=>Math.max(0,p.ms-p.authMs-p.locationMs)))};
}
