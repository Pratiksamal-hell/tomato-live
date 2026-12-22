import {it,expect} from "vitest";
import {RedisLocations} from "../src/location.js";

it("reads flat GEO results for both the restaurant and the next rider",async()=>{
  const seen=Date.now();
  const store=new RedisLocations(async command=>{
    expect(command.slice(-4,-2)).toEqual([85,20]);
    return ["a","0.0000",String(seen),"b","555.92",String(seen)];
  });
  expect(await store.nearby(20,85)).toEqual([{id:"a",meters:0,seen},{id:"b",meters:556,seen}]);
});
it("distinguishes empty GEO results from malformed responses",async()=>{
  expect(await new RedisLocations(async()=>[]).nearby(20,85)).toEqual([]);
  await expect(new RedisLocations(async()=>["a","1"]).nearby(20,85)).rejects.toThrow("GEO_RESPONSE");
});
