import assert from "node:assert/strict";
const base="http://127.0.0.1:3000";
const batch=await fetch(base+"/api/eval/actors",{method:"POST",headers:{"Content-Type":"application/json"},
  body:JSON.stringify({riders:2,customers:1,restaurants:1,near:{lat:20.2961,lng:85.8245},rider_capacity:2})});
if(!batch.ok)throw Error("Actor creation failed: HTTP "+batch.status+". Check local setup and restart the server.");
const {riders,restaurants,customers}=await batch.json();
console.log("Created four demo actors");
const read=async(path,actor)=>fetch(base+path,{headers:{Authorization:"Bearer "+actor.token}});
for(const [actor,role] of [[riders[0],"RIDER"],[customers[0],"CUSTOMER"],[restaurants[0],"RESTAURANT"]]){
  const me=await read("/api/auth/me",actor);
  assert.equal(me.status,200);
  const user=await me.json();
  assert.equal(user.role,role);
  assert.equal(user.id,actor.id);
}
const path="/api/riders/"+riders[0].id+"/profile";
assert.equal((await read(path,riders[0])).status,200);
assert.equal((await read(path,riders[1])).status,403);
assert.equal((await read(path,customers[0])).status,403);
assert.equal((await fetch(base+"/api/auth/me")).status,401);
console.log("PASS: identities, own profile, other rider denied, customer denied, missing token denied");
