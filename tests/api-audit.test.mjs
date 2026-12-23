import {it,expect} from "vitest";
import {plan,Audit,stats,events,passed,gpsBreakdown,responseBreakdown} from "../scripts/api-audit.mjs";

it("keeps all workloads local by default and permits only fixed hosted profiles",()=>{
  expect(plan(["benchmark"])).toMatchObject({orders:300,riders:100,window:100000,base:"http://127.0.0.1:3000"});
  expect(plan(["demo"])).toMatchObject({orders:200,riders:100});
  expect(plan(["smoke","--render"]).orders).toBe(12);
  for(const args of [["demo","--render"],["smoke","http://example.org"],["__proto__"],[]])
    expect(()=>plan(args)).toThrow();
});
it("measures tail latency without inventing absent samples",()=>{
  expect(stats([])).toBeNull();
  const a=Array.from({length:100},(_,i)=>100-i);
  expect(stats(a)).toEqual({count:100,p50:50,p95:95,p99:99,max:100});
  expect(a[0]).toBe(100);
});
const a={id:"a",capacity:2},b={id:"b",capacity:1};
it("counts pending offers alongside held slots without double counting the same order",()=>{
  const x=new Audit();
  x.accept(a,"1");
  x.poll(a,x.pollStart("a"),[{order_id:"1"},{order_id:"2"}]);
  expect(x.over.size).toBe(0);
  x.poll(a,x.pollStart("a"),[{order_id:"2"},{order_id:"3"}]);
  expect(x.over.size).toBe(1);
});
it("detects a second confirmed acceptance and a rider above capacity",()=>{
  const x=new Audit();
  x.accept(a,"1");x.accept(b,"1");x.accept(b,"2");
  expect([...x.duplicates]).toEqual(["1"]);
  expect([...x.over]).toEqual(["b"]);
});
it("frees a slot before the next delivery and preserves a poll snapshot",()=>{
  const x=new Audit();
  x.accept(b,"1");const held=x.pollStart("b");
  x.release(b,"1");x.accept(b,"2");
  expect([...held]).toEqual(["1"]);
  expect(x.over.size).toBe(0);
});
async function decode(parts){
  const stream=new ReadableStream({start(c){
    for(const s of parts)c.enqueue(new TextEncoder().encode(s));
    c.close();
  }});
  const out=[];
  for await(const frame of events(stream))out.push(frame);
  return out;
}
it("decodes fragmented frames and ignores heartbeats",async()=>{
  expect(await decode([": heartbeat\r","\n\r\nda","ta: {\"id\":1}\n\ndata: {\ndata: \"id\":2}\n\n"]))
    .toEqual([{id:1},{id:2}]);
});
it("rejects truncated and invalid stream data",async()=>{
  await expect(decode(["data: {"])).rejects.toThrow();
  await expect(decode(["data: wrong\n\n"])).rejects.toThrow();
});
it("fails closed if any required check, delivery, movement or deadline is missing",()=>{
  const r={orders:12,riders:6,created:12,ready:12,confirmed:12,delivered:12,assignments:12,
    firstObservedOfferMs:{count:12},lastConfirmedMs:120000,pings:12,rounds:2,duplicateOrders:0,overCapacityRiders:0,
    checks:{idempotency:true,paymentReplay:true,acceptRace:true,support:true,tracking:true},errors:{}};
  expect(passed(r)).toBe(true);
  for(const change of [{checks:{}},{confirmed:11},{lastConfirmedMs:120001},{errors:{timeout:1}},
    {pings:11},{duplicateOrders:1},{overCapacityRiders:1},{firstObservedOfferMs:null}])
    expect(passed({...r,...change})).toBe(false);
});

it("defaults the 100-rider GPS preflight to localhost and requires every ping within budget",()=>{
  expect(plan(["gps"])).toMatchObject({orders:0,riders:100,base:"http://127.0.0.1:3000"});
  expect(plan(["gps","--render"])).toEqual({...plan(["gps"]),base:"https://tomato-live-2wor.onrender.com"});
  const r={profile:"gps",orders:0,riders:100,rounds:3,pings:300,errors:{},created:0,requestCount:303,gpsTiming:{measured:300,missing:0},
    gpsRounds:[{durationMs:5000},{durationMs:1210},{durationMs:1400}]};
  expect(passed(r)).toBe(true);
  for(const changes of [{pings:299},{created:1},{requestCount:304},{gpsTiming:{measured:299,missing:1}},{rounds:2},{errors:{"gps.overrun":1}}])
    expect(passed({...r,...changes})).toBe(false);
  r.gpsRounds[0].durationMs++;
  expect(passed(r)).toBe(false);
});

it("allows the fixed 50-order run only on localhost or the explicit project host",()=>{
  const workload={orders:50,riders:25,window:25000};
  expect(plan(["intermediate"])).toMatchObject({...workload,base:"http://127.0.0.1:3000"});
  expect(plan(["intermediate","--render"])).toMatchObject({...workload,base:"https://tomato-live-2wor.onrender.com"});
  for(const args of [["intermediate","https://example.org"],["intermediate","--render","extra"],["demo","--render"],["gps","--render","extra"],["gps","https://example.org"]])
    expect(()=>plan(args)).toThrow();
});

it("keeps medium on the two fixed targets and preserves two orders per second",()=>{
  const local=plan(["medium"]);
  expect(local).toMatchObject({orders:100,riders:50,window:50000,base:"http://127.0.0.1:3000"});
  expect(plan(["medium","--render"])).toEqual({...local,base:"https://tomato-live-2wor.onrender.com"});
  expect(()=>plan(["medium","https://example.com"])).toThrow();
  expect(()=>plan(["medium","--render","extra"])).toThrow();
});
it("pairs GPS stage measurements per response and excludes missing headers",()=>{
  const result=gpsBreakdown([{ms:150,authMs:90,locationMs:10},{ms:140,authMs:10,locationMs:90},
    {ms:600,authMs:null,locationMs:null}]);
  expect(result).toMatchObject({measured:2,missing:1,outsideHandlerMs:{p50:40,max:50}});
  expect(gpsBreakdown([]).authMs).toBeNull();
});

it("requires complete timing evidence even if all GPS writes succeeded",()=>{
  const r={profile:"gps",orders:0,riders:100,rounds:3,pings:300,errors:{},created:0,requestCount:303,
    gpsRounds:Array.from({length:3},()=>({durationMs:1000})),gpsTiming:{measured:300,missing:0}};
  expect(passed({...r,gpsTiming:undefined})).toBe(false);
  expect(passed({...r,gpsTiming:{measured:300,missing:1}})).toBe(false);
  expect(passed({...r,gpsRounds:[{},...r.gpsRounds.slice(1)]})).toBe(false);
});

it("permits the fixed large profile and preserves the mixed workload success gates",()=>{
  const local=plan(["large"]);
  expect(local).toEqual({name:"large",orders:200,riders:75,window:100000,base:"http://127.0.0.1:3000"});
  expect(plan(["large","--render"])).toEqual({...local,base:"https://tomato-live-2wor.onrender.com"});
  for(const args of [["large","https://example.org"],["large","--render","extra"],["demo","--render"]])
    expect(()=>plan(args)).toThrow();
  const r={profile:"large",orders:200,riders:75,created:200,ready:200,assignments:200,delivered:200,confirmed:200,
    firstObservedOfferMs:{count:200},lastConfirmedMs:107000,rounds:22,pings:1650,duplicateOrders:0,overCapacityRiders:0,
    gpsRounds:Array.from({length:22},()=>({durationMs:5000})),gpsTiming:{measured:1650,missing:0},
    checks:{idempotency:true,paymentReplay:true,acceptRace:true,support:true,tracking:true},errors:{}};
  expect(passed(r)).toBe(true);
  for(const change of [{orders:201},{riders:74},{confirmed:199},{pings:1649},{gpsTiming:{measured:1649,missing:1}},
    {lastConfirmedMs:120001},{gpsRounds:[]},{gpsRounds:undefined},{gpsTiming:undefined},{pings:undefined},{duplicateOrders:1},{overCapacityRiders:1},{errors:{"gps.overrun":1}}])
    expect(passed({...r,...change})).toBe(false);
});

it("allows only the fixed full benchmark and keeps all delivery and timing gates",()=>{
  const local=plan(["benchmark"]);
  expect(local).toEqual({name:"benchmark",orders:300,riders:100,window:100000,base:"http://127.0.0.1:3000"});
  expect(plan(["benchmark","--render"])).toEqual({...local,base:"https://tomato-live-2wor.onrender.com"});
  for(const args of [["benchmark","https://example.org"],["benchmark","--render","extra"],["demo","--render"]])
    expect(()=>plan(args)).toThrow();
  const r={profile:"benchmark",orders:300,riders:100,created:300,ready:300,assignments:300,delivered:300,confirmed:300,
    firstObservedOfferMs:{count:300},lastConfirmedMs:107000,rounds:22,pings:2200,duplicateOrders:0,overCapacityRiders:0,
    gpsRounds:Array.from({length:22},()=>({durationMs:5000})),gpsTiming:{measured:2200,missing:0},
    checks:{idempotency:true,paymentReplay:true,acceptRace:true,support:true,tracking:true},errors:{}};
  expect(passed(r)).toBe(true);
  for(const change of [{orders:299},{riders:99},{confirmed:299},{pings:2199},{gpsTiming:{measured:2199,missing:1}},
    {lastConfirmedMs:120001},{gpsRounds:[]},{gpsRounds:undefined},{gpsTiming:undefined},{pings:undefined},
    {gpsRounds:[{durationMs:5001},...r.gpsRounds.slice(1)]},{duplicateOrders:1},{overCapacityRiders:1},{errors:{"gps.overrun":1}}])
    expect(passed({...r,...change})).toBe(false);
});
it("summarizes completed client header and body measurements independently",()=>{
  expect(responseBreakdown([])).toEqual({count:0,headersMs:null,bodyMs:null});
  expect(responseBreakdown([{headersMs:100,bodyMs:31},{headersMs:175,bodyMs:3}])).toEqual({
    count:2,headersMs:{count:2,p50:100,p95:175,p99:175,max:175},bodyMs:{count:2,p50:3,p95:31,p99:31,max:31}});
});
