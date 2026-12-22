import {it,expect} from "vitest";
import {snapshot} from "../src/tracking.js";
import {RedisLocations} from "../src/location.js";
import {buildApp} from "../src/app.js";

const now=1700000000000;
const row={id:"order",status:"PICKED_UP",rider_id:"rider",latitude:20,longitude:85,delivery_lat:20.03,delivery_lng:85};
const fix={lat:20,lng:85,seen:now};
it("does not estimate when no rider is assigned",()=>{
  expect(snapshot({...row,rider_id:null},fix,now)).toMatchObject({eta_seconds:null,rider_location:null});
});
it("drops the location and ETA at 60 seconds",()=>{
  expect(snapshot(row,fix,now+59999).rider_location).toBeTruthy();
  expect(snapshot(row,fix,now+60000)).toMatchObject({eta_seconds:null,rider_location:null});
});
it("accounts for pickup before estimating the direct remaining leg",()=>{
  const before=snapshot({...row,status:"READY"},fix,now);
  const after=snapshot(row,fix,now);
  expect(before.eta_seconds).toBe(after.eta_seconds!+120);
  expect(snapshot(row,{...fix,lat:20.02},now).eta_seconds).toBeLessThan(after.eta_seconds!);
});
it("removes the rider after delivery or cancellation",()=>{
  for(const status of ["DELIVERED","CANCELLED"]){
    expect(snapshot({...row,status},fix,now)).toMatchObject({rider_id:null,rider_location:null,eta_seconds:status==="DELIVERED"?0:null});
  }
});
it("reads multiple riders with one command and keeps latitude and longitude in order",async()=>{
  let calls=0;
  const store=new RedisLocations(async()=>{calls++;return ["a","85","20",String(now),"b","81","25",String(now)];});
  await store.positions([]);
  const result=await store.positions(["a","b"]);
  expect(calls).toBe(1);
  expect(result.get("a")).toEqual(fix);
  expect(result.get("b")?.lat).toBe(25);
});
it("requires authentication before starting SSE",async()=>{
  const app=await buildApp();
  try{
    const res=await app.inject({url:"/api/orders/41e5f129-d56b-4b15-85ed-f91de6eea199/track"});
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
    expect(app.swagger().paths?.["/api/orders/{id}/track"]?.get).toBeDefined();
  }finally{await app.close();}
});
