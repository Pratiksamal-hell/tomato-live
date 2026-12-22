import {it,expect} from "vitest";
import {randomBytes,randomUUID} from "node:crypto";
import {buildApp} from "../src/app.js";
import {riderChecks} from "../src/auth.js";

it("batches simultaneous rider checks and keeps individual results separate",async()=>{
  const calls:unknown[][]=[];
  const check=riderChecks({async query(_sql,args){calls.push(args);return {rows:[{id:"one"}]};}});
  expect(await Promise.all([check("one"),check("two"),check("one")])).toEqual([true,false,true]);
  expect(calls).toEqual([[["one","two"]]]);
});
it("fails the entire batch on database errors and recovers on a later request",async()=>{
  let offline=true;
  const check=riderChecks({async query(){
    if(offline)throw Error("offline");
    return {rows:[{id:"a"}]};
  }});
  const results=await Promise.allSettled([check("a"),check("b")]);
  expect(results.map(r=>r.status)).toEqual(["rejected","rejected"]);
  offline=false;
  expect(await check("a")).toBe(true);
});
it("requires JSON numbers for coordinates, amounts and actor counts",async()=>{
  const app=await buildApp();
  try{
    const id=randomUUID();
    for(const [url,payload] of [
      ["/api/riders/"+id+"/location",{lat:null,lng:85}],
      ["/api/riders/"+id+"/location",{lat:"20",lng:85}],
      ["/api/orders",{restaurant_id:id,total:true,delivery_location:{lat:20,lng:85}}],
      ["/api/eval/actors",{riders:[1],restaurants:1,customers:1,near:{lat:20,lng:85}}],
      ["/api/eval/actors",{riders:1,restaurants:1,customers:1,near:{lat:86,lng:85}}]
    ] as const){
      const response=await app.inject({method:"POST",url,payload,headers:{"idempotency-key":"check"}});
      expect(response.statusCode).toBe(400);
    }
  }finally{await app.close();}
});
it("does not open a tracking stream for HEAD",async()=>{
  const app=await buildApp();
  try{
    const res=await app.inject({method:"HEAD",url:"/api/orders/"+randomUUID()+"/track"});
    expect(res.statusCode).toBe(404);
  }finally{await app.close();}
});
it("returns a redacted 503 when rider activity cannot be verified",async()=>{
  const app=await buildApp(false,undefined,{enabled:true,secret:randomBytes(32).toString("hex"),
    db:{async query(sql){if(sql.includes("ANY("))throw Error("private details");return {rows:[]};}}});
  try{
    const actor=(await app.inject({method:"POST",url:"/api/eval/actors",
      payload:{riders:1,restaurants:0,customers:0,near:{lat:20,lng:85}}})).json().riders[0];
    const res=await app.inject({method:"POST",url:"/api/riders/"+actor.id+"/location",
      headers:{authorization:"Bearer "+actor.token},payload:{lat:20,lng:85}});
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("AUTH_UNAVAILABLE");
    expect(res.body).not.toContain("private details");
  }finally{await app.close();}
});
