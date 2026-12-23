import {expect,it} from "vitest";
import {offerReader} from "../src/dispatch.js";

it("shares a query while keeping rider results private and ordered",async()=>{
  const calls:unknown[][]=[];
  const read=offerReader({async query(_sql,params){
    calls.push(params);
    return {rows:[
      {rider_id:"a",offer_id:"a1",order_id:"o1"},
      {rider_id:"b",offer_id:"b1",order_id:"o2"},
      {rider_id:"a",offer_id:"a2",order_id:"o3"}
    ]};
  }});
  const [a,b,c,again]=await Promise.all([read("a"),read("b"),read("c"),read("a")]);
  expect(calls).toEqual([[["a","b","c"]]]);
  expect(a).toEqual({offers:[{offer_id:"a1",order_id:"o1"},{offer_id:"a2",order_id:"o3"}]});
  expect(again).toEqual(a);
  expect(b).toEqual({offers:[{offer_id:"b1",order_id:"o2"}]});
  expect(c).toEqual({offers:[]});
});
it("does not return stale offers to a later poll",async()=>{
  let n=0;
  const read=offerReader({async query(){return {rows:n++?[]:[{rider_id:"a",order_id:"o",offer_id:"x"}]};}});
  expect((await read("a")).offers).toHaveLength(1);
  expect((await read("a")).offers).toHaveLength(0);
});
it("rejects the failed batch and permits recovery",async()=>{
  let fail=true;
  const read=offerReader({async query(){if(fail)throw Error("offline");return {rows:[]};}});
  const results=await Promise.allSettled([read("a"),read("b")]);
  expect(results.map(r=>r.status)).toEqual(["rejected","rejected"]);
  fail=false;
  expect((await read("a")).offers).toEqual([]);
});
