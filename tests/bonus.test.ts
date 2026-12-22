import {it,expect} from "vitest";
import {planPair,dispatchPolicy} from "../src/routes.js";
import {ActorLimits} from "../src/limits.js";

const a={id:"a",restaurant_id:"r",status:"READY",latitude:20,longitude:85,delivery_lat:20.01,delivery_lng:85};
const b={...a,id:"b",delivery_lat:20.008};
it("orders a shared pickup by nearest drop first",()=>{
  expect(planPair([a,b])).toMatchObject({first:"b",second:"a",extra_meters:0});
});
it("rejects distant destinations and large detours",()=>{
  expect(planPair([a,{...b,delivery_lat:20.1}])).toBeNull();
  expect(planPair([a,{...b,delivery_lng:85.006,delivery_lat:20.009}])).toBeNull();
});
it("requires exactly two uncollected orders from one restaurant",()=>{
  expect(planPair([a,{...b,restaurant_id:"s"}])).toBeNull();
  expect(planPair([a,{...b,status:"PICKED_UP"}])).toBeNull();
  expect(planPair([a,b,b])).toBeNull();
});
it("expands only under a local shortage",()=>{
  expect(dispatchPolicy(2,[]).radius).toBe(5000);
  expect(dispatchPolicy(3,[{meters:100},{meters:200},{meters:5000}]).surge).toBe(false);
  expect(dispatchPolicy(3,[{meters:5001}])).toEqual({surge:true,radius:8000});
});
it("keeps separate users and routes independent and resets after a minute",()=>{
  const limits=new ActorLimits();
  const route="/api/support/ask";
  for(let i=0;i<20;i++)expect(limits.take("a",route,0).retry).toBe(0);
  expect(limits.take("a",route,59001).retry).toBe(1);
  expect(limits.take("b",route,59001).retry).toBe(0);
  expect(limits.take("a","/api/orders",59001).retry).toBe(0);
  expect(limits.take("a",route,60000).remaining).toBe(19);
});
