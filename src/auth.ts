import {ActorLimits} from "./limits.js";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SignJWT, jwtVerify } from "jose";

type Role = "RIDER" | "RESTAURANT" | "CUSTOMER" | "ADMIN";
export type Actor = {id:string, role:Role};
type Batch = {riders:number, restaurants:number, customers:number, near:{lat:number,lng:number}, rider_capacity?:number};
export type Database = {query(sql:string, params:unknown[]):Promise<{rows:Record<string,unknown>[]}>};
export type AuthOptions = {gpsDb?:Database|undefined, db:Database|undefined, secret:string, enabled:boolean, transaction?: import("./orders.js").Transaction, dispatch?:import("./dispatch.js").Dispatcher, paymentSecret?:string};
const issuer = "tomato-live";
const audience = "tomato-live-api";
const bearer = [{bearerAuth:[]}];

function failure(req:FastifyRequest,reply:FastifyReply,status:number,code:string) {
  if(status===401) reply.header("www-authenticate","Bearer");
  return reply.code(status).send({error:{code,message:code.replaceAll("_"," "),request_id:req.id}});
}

// One statement commits the whole batch, including all profile records, or none.
const createBatch = `
WITH input AS (
 SELECT * FROM jsonb_to_recordset($1::jsonb) AS t(id uuid, role text)
), created AS (
 INSERT INTO users(id,role,name,email,is_evaluation)
 SELECT id,role,'Demo '||role,id::text||'@actors.invalid',true FROM input
 RETURNING id,role,name
), rider_profiles AS (
 INSERT INTO riders(id,capacity) SELECT id,$2::smallint FROM created WHERE role='RIDER'
)
INSERT INTO restaurants(id,name,latitude,longitude)
 SELECT id,name,$3::float8,$4::float8 FROM created WHERE role='RESTAURANT'`;

const actorSchema = (rider=false) => ({
  type:"object",required:rider?["id","token","capacity"]:["id","token"],
  properties:{id:{type:"string",format:"uuid"},token:{type:"string"},...(rider?{capacity:{type:"integer"}}:{})}
});
const count={type:"integer",minimum:0,maximum:500};
const batchSchema={
  type:"object",additionalProperties:false,required:["riders","customers","restaurants","near"],
  properties:{riders:count,customers:count,restaurants:count,rider_capacity:{type:"integer",minimum:1,maximum:100},
    near:{type:"object",required:["lat","lng"],additionalProperties:false,properties:{
      lat:{type:"number",minimum:-85.05112878,maximum:85.05112878},lng:{type:"number",minimum:-180,maximum:180}
    }}}
};

// Share only pending reads. Never cache an approval across requests.
export function riderChecks(db:Database, serial=false){
  type Waiter={id:string,resolve:(ok:boolean)=>void,reject:(error:unknown)=>void};
  let pending:Waiter[]=[];
  // The GPS pool has one connection. Accumulate arrivals while it is busy
  // instead of queueing many tiny queries behind the current one.
  let busy=false;
  async function flush(){
    if(serial)busy=true;
    const batch=pending.splice(0,128);
    if(!serial && pending.length)setTimeout(flush,5);
    try{
      const ids=[...new Set(batch.map(w=>w.id))];
      const result=await db.query(
        "SELECT id FROM users WHERE id=ANY($1::uuid[]) AND role='RIDER' AND is_active AND is_evaluation",[ids]);
      const active=new Set(result.rows.map(row=>row.id));
      for(const w of batch)w.resolve(active.has(w.id));
    }catch(error){
      for(const w of batch)w.reject(error);
    }finally{
      if(serial){
        busy=false;
        if(pending.length)setTimeout(flush,0);
      }
    }
  }
  return (id:string)=>new Promise<boolean>((resolve,reject)=>{
    pending.push({id,resolve,reject});
    if(!busy && pending.length===1)setTimeout(flush,serial?20:5);
  });
}

export function registerAuth(app: FastifyInstance, options?: AuthOptions) {
  const db=options?.db;
  const enabled=options?.enabled===true;
  const key=new TextEncoder().encode(options?.secret.trim() ?? "");
  if(enabled && (!db || key.length<32)) throw new Error("Evaluation configuration incomplete");
  const checkGps=options?.gpsDb?riderChecks(options.gpsDb,true):undefined;
  const checkRider=db?riderChecks(db):undefined;
  const limits=new ActorLimits();
  let reset=0, remaining=0;

  app.post<{Body:Batch}>("/api/eval/actors",{bodyLimit:4096,schema:{
    tags:["Evaluation"],summary:"Create temporary evaluation identities (requires EVAL_ENABLED=true)",
    description:"Tokens expire after 24 hours. Actor records remain in PostgreSQL. Only use synthetic data.",
    body:batchSchema,response:{200:{type:"object",required:["riders","restaurants","customers"],properties:{
      riders:{type:"array",items:actorSchema(true)},restaurants:{type:"array",items:actorSchema()},
      customers:{type:"array",items:actorSchema()}
    }}}
  }},async(req,reply)=>{
    reply.header("cache-control","no-store");
    if(!enabled || !db) return failure(req,reply,404,"EVALUATION_DISABLED");
    const {riders,restaurants,customers,near,rider_capacity:capacity=2}=req.body;
    const total=riders+restaurants+customers;
    if(!total || total>1000) return failure(req,reply,400,"INVALID_BATCH_SIZE");
    // Bound public database writes on this single instance. Budget resets on restart.
    if(Date.now()>=reset){reset=Date.now()+60000;remaining=2000;}
    if(total>remaining) {
      reply.header("retry-after",Math.max(1,Math.ceil((reset-Date.now())/1000)));
      return failure(req,reply,429,"ACTOR_LIMIT");
    }
    remaining-=total;
    const actors:Actor[]=[];
    async function group(role:Exclude<Role,"ADMIN">,n:number) {
      return Promise.all(Array.from({length:n},async()=>{
        const id=randomUUID();
        actors.push({id,role});
        const token=await new SignJWT({role,evaluation:true}).setProtectedHeader({alg:"HS256",typ:"JWT"})
          .setSubject(id).setIssuedAt().setExpirationTime("24h").setIssuer(issuer).setAudience(audience).sign(key);
        return role==="RIDER"?{id,token,capacity}:{id,token};
      }));
    }
    const result={riders:await group("RIDER",riders),restaurants:await group("RESTAURANT",restaurants),
      customers:await group("CUSTOMER",customers)};
    await db.query(createBatch,[JSON.stringify(actors),capacity,near.lat,near.lng]);
    return result;
  });

  async function authorize(req:FastifyRequest, reply:FastifyReply, roles:Role[],owner?:string,mode?:"ping"|"offers") {
    reply.header("cache-control","no-store");
    const reject=()=>{failure(req,reply,401,"UNAUTHORIZED");return undefined;};
    const token=/^Bearer ([^ ]+)$/i.exec(req.headers.authorization??"")?.[1];
    if(!token || !enabled || !db) return reject();
    let actor:Actor;
    try {
      const {payload:p}=await jwtVerify(token,key,{issuer,audience,algorithms:["HS256"],requiredClaims:["exp","sub","iat"]});
      if(!p.sub || p.evaluation!==true || !["RIDER","RESTAURANT","CUSTOMER","ADMIN"].includes(String(p.role))) return reject();
      actor={id:p.sub,role:p.role as Role};
    } catch {return reject();}
    if(!roles.includes(actor.role) || (owner && actor.id!==owner)){
      failure(req,reply,403,"FORBIDDEN");return;
    }
    const budget=limits.take(actor.id,req.routeOptions.url??"unknown");
    reply.header("X-RateLimit-Limit",budget.limit).header("X-RateLimit-Remaining",budget.remaining);
    if(budget.retry){
      reply.header("Retry-After",budget.retry);
      failure(req,reply,429,"RATE_LIMITED");return;
    }
    if((mode==="ping"||mode==="offers") && actor.role==="RIDER" && owner===actor.id && checkRider){
      const check=mode==="ping" && checkGps ? checkGps : checkRider;
      try{return await check(actor.id)?actor:reject();}
      catch{failure(req,reply,503,"AUTH_UNAVAILABLE");return;}
    }
    const result=await db.query("SELECT id FROM users WHERE id=$1 AND role=$2 AND is_active AND is_evaluation",[actor.id,actor.role]);
    if(!result.rows.length) return reject();
    return actor;
  }

  app.get("/api/auth/me",{schema:{tags:["Authentication"],security:bearer,summary:"Read the signed-in evaluation identity",
    response:{200:{type:"object",properties:{id:{type:"string"},role:{type:"string"}}}}}},async(req,reply)=>{
    const actor=await authorize(req,reply,["RIDER","CUSTOMER","RESTAURANT","ADMIN"]);
    return actor??reply;
  });
  app.get<{Params:{id:string}}>("/api/riders/:id/profile",{schema:{tags:["Riders"],security:bearer,
    summary:"Read your own rider profile",params:{type:"object",required:["id"],properties:{id:{type:"string",format:"uuid"}}},
    response:{200:{type:"object",properties:{id:{type:"string"},capacity:{type:"integer"},is_available:{type:"boolean"}}}}
  }},async(req,reply)=>{
    const actor=await authorize(req,reply,["RIDER"],req.params.id);
    if(!actor || !db) return reply;
    const row=(await db.query("SELECT id,capacity,is_available FROM riders WHERE id=$1",[actor.id])).rows[0];
    return row??failure(req,reply,404,"PROFILE_MISSING");
  });
  const countSchema={type:"integer",minimum:0};
  app.get("/api/admin/dispatch",{schema:{
    tags:["Operations"],security:bearer,summary:"Read dispatch queue counts (admin only)",
    description:"Point-in-time job counts. Due and expired leases are subsets of pending and processing respectively.",
    response:{200:{type:"object",properties:{pending:countSchema,due:countSchema,
      processing:countSchema,expired_leases:countSchema}}}
  }},async(req,reply)=>{
    const admin=await authorize(req,reply,["ADMIN"]);
    if(!admin||!db)return reply;
    const result=await db.query(`SELECT
      count(*) FILTER (WHERE status='PENDING')::int AS pending,
      count(*) FILTER (WHERE status='PENDING' AND available_at<=statement_timestamp())::int AS due,
      count(*) FILTER (WHERE status='PROCESSING')::int AS processing,
      count(*) FILTER (WHERE status='PROCESSING' AND lease_until<=statement_timestamp())::int AS expired_leases
      FROM dispatch_jobs WHERE status IN ('PENDING','PROCESSING')`,[]);
    return result.rows[0];
  });
  return authorize;
}
