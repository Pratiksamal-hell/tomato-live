import type {FastifyInstance} from "fastify";
import type {Pool} from "pg";
import {createHash,createHmac,timingSafeEqual} from "node:crypto";
import type {Actor,AuthOptions,Database,registerAuth} from "./auth.js";

export class OrderError extends Error {
  constructor(public statusCode:number, code:string){super(code);}
}
function fail(status:number,code:string):never {throw new OrderError(status,code);}
export type Transaction = <T>(work:(db:Database)=>Promise<T>)=>Promise<T>;

export function transactions(pool:Pool):Transaction {
  return async work=>{
    for(let attempt=0;;attempt++){
      const c=await pool.connect();
      let discard=false;
      try{
        await c.query("BEGIN ISOLATION LEVEL READ COMMITTED; SET LOCAL lock_timeout='6s'");
        const value=await work(c);
        await c.query("COMMIT");
        return value;
      }catch(e){
        try{await c.query("ROLLBACK");}catch{discard=true;}
        const code=(e as {code?:string}).code;
        if(attempt>=2 || discard || (code!=="40P01" && code!=="40001")) throw e;
      }finally{c.release(discard);}
    }
  };
}
type Point={lat:number,lng:number};
type Input={restaurant_id:string,total:number,delivery_location?:Point,delivery_lat?:number,delivery_lng?:number};
type Row=Record<string,unknown>;
type Change={status:string,reason?:string};
type Params={id:string};
const uuid={type:"string",format:"uuid"};
const params={type:"object",required:["id"],properties:{id:uuid}};
const lat={type:"number",minimum:-90,maximum:90};
const lng={type:"number",minimum:-180,maximum:180};
const point={type:"object",required:["lat","lng"],properties:{lat,lng}};
const orderSchema={type:"object",properties:{id:uuid,rider_id:uuid,customer_id:uuid,restaurant_id:uuid,
  status:{type:"string"},payment_status:{type:"string"},total:{type:"number"},delivery_location:point,
  version:{type:"integer"}}};
const common={tags:["Orders"],security:[{bearerAuth:[]}]};
function view(row:Row){
  return {id:row.id,customer_id:row.customer_id,restaurant_id:row.restaurant_id,
    total:Number(row.total),status:row.status,payment_status:row.payment_status,
    delivery_location:{lat:row.delivery_lat,lng:row.delivery_lng},version:row.version};
}
function money(n:unknown):string{
  if(typeof n!=="number" || !Number.isFinite(n) || n<=0 || n>=1e10 || Number(n.toFixed(2))!==n)
    fail(400,"INVALID_AMOUNT");
  return n.toFixed(2);
}
async function one(db:Database,sql:string,...values:unknown[]){
  return (await db.query(sql,values)).rows[0];
}
async function event(db:Database,id:unknown,type:string,actor?:Actor,reason?:string){
  await db.query("INSERT INTO order_events(order_id,event_type,actor_id,reason_code) VALUES($1,$2,$3,$4)",
    [id,type,actor?.id??null,reason??null]);
}
async function load(db:Database,id:string,lock=false){
  return (await one(db,"SELECT * FROM orders WHERE id=$1"+(lock?" FOR UPDATE":""),id))??fail(404,"ORDER_NOT_FOUND");
}
function ownerOrAdmin(o:Row,a:Actor){
  return a.role==="ADMIN" || (a.role==="CUSTOMER" && a.id===o.customer_id) ||
    (a.role==="RESTAURANT" && a.id===o.restaurant_id);
}
async function canRead(db:Database,o:Row,a:Actor){
  if(ownerOrAdmin(o,a))return;
  if(a.role==="RIDER" && await one(db,"SELECT 1 FROM assignments WHERE order_id=$1 AND rider_id=$2 AND ended_at IS NULL",o.id,a.id))return;
  fail(403,"FORBIDDEN");
}
async function create(db:Database,a:Actor,key:string,b:Input){
  const amount=money(b.total);
  const p=b.delivery_location??{lat:b.delivery_lat,lng:b.delivery_lng};
  if(p.lat==null||p.lng==null || (b.delivery_location && (b.delivery_lat!=null||b.delivery_lng!=null)))
    fail(400,"INVALID_DELIVERY_LOCATION");
  const hash=createHash("sha256").update(JSON.stringify([b.restaurant_id.toLowerCase(),amount,p.lat,p.lng])).digest("hex");
  // Serialize the first write before a key row exists. The next statement sees the winner's commit.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[a.id+":"+key]);
  const old=await one(db,"SELECT request_hash,response_body FROM idempotency_keys WHERE customer_id=$1 AND idempotency_key=$2",a.id,key);
  if(old){
    if(old.request_hash!==hash)fail(409,"IDEMPOTENCY_CONFLICT");
    return old.response_body;
  }
  const row=await one(db,`INSERT INTO orders(customer_id,restaurant_id,total,delivery_lat,delivery_lng)
    SELECT $1,r.id,$3,$4,$5 FROM restaurants r JOIN users u ON u.id=r.id
    WHERE r.id=$2 AND r.is_active AND u.is_active RETURNING *`,a.id,b.restaurant_id,amount,p.lat,p.lng);
  if(!row)fail(404,"RESTAURANT_NOT_FOUND");
  const body=view(row);
  await db.query(`WITH placed AS (
    INSERT INTO order_events(order_id,event_type,actor_id) VALUES($4,'PLACED',$1)
  ) INSERT INTO idempotency_keys(customer_id,idempotency_key,request_hash,order_id,response_body,response_status)
    VALUES($1,$2,$3,$4,$5,201)`,[a.id,key,hash,row.id,JSON.stringify(body)]);
  return body;
}

async function change(db:Database,id:string,a:Actor,b:Change){
  const o=await load(db,id,true);
  if(a.role==="RIDER"){
    // Order first, then the assigned rider. Reject any other rider before mutation.
    const assigned=await one(db,`SELECT r.id FROM assignments x JOIN riders r ON r.id=x.rider_id
      WHERE x.order_id=$1 AND x.rider_id=$2 AND x.ended_at IS NULL FOR UPDATE OF r`,id,a.id);
    if(!assigned)fail(403,"FORBIDDEN");
  }else await canRead(db,o,a);
  const next=b.status;
  const reason=b.reason?.trim();
  const rules:Record<string,[string,string,string]>={
    ACCEPTED:["PLACED","RESTAURANT","accepted_at"],READY:["ACCEPTED","RESTAURANT","ready_at"],
    PICKED_UP:["READY","RIDER","picked_up_at"],DELIVERED:["PICKED_UP","RIDER","delivered_at"]
  };
  let field="cancelled_at";
  if(next==="CANCELLED"){
    if(a.role==="RIDER" || (a.role==="CUSTOMER" && o.status==="READY"))fail(403,"FORBIDDEN");
    if(!["PLACED","ACCEPTED","READY"].includes(String(o.status)))fail(409,"INVALID_TRANSITION");
    if(o.status==="READY"&&!reason)fail(400,"REASON_REQUIRED");
  }else{
    const rule=rules[next];
    if(!rule || o.status!==rule[0])fail(409,"INVALID_TRANSITION");
    if(a.role!==rule[1])fail(403,"FORBIDDEN");
    if(o.payment_status!=="SUCCEEDED")fail(409,"PAYMENT_REQUIRED");
    field=rule[2];
  }
  if(next==="CANCELLED"){
    await db.query(`SELECT id FROM riders WHERE id IN (
      SELECT rider_id FROM assignments WHERE order_id=$1 AND ended_at IS NULL
      UNION SELECT rider_id FROM dispatch_offers WHERE order_id=$1 AND status='PENDING'
    ) ORDER BY id FOR UPDATE`,[id]);
    await db.query("UPDATE dispatch_offers SET status='CANCELLED',responded_at=clock_timestamp() WHERE order_id=$1 AND status='PENDING'",[id]);
    await db.query(`UPDATE dispatch_jobs SET status='COMPLETED',lease_token=NULL,lease_until=NULL,completed_at=clock_timestamp()
      WHERE order_id=$1 AND status IN ('PENDING','PROCESSING')`,[id]);
    if(o.payment_status==="SUCCEEDED")await event(db,id,"REFUND_REQUIRED",a);
  }
  // All effects depend on the updated row. A queue or event failure rolls back the transition.
  // The timestamp column comes only from the fixed rules above.
  const updated=await one(db,`WITH changed AS (
    UPDATE orders SET status=$2,${field}=clock_timestamp(),updated_at=clock_timestamp(),
      cancellation_reason=$3,version=version+1 WHERE id=$1 RETURNING *
  ), logged AS (
    INSERT INTO order_events(order_id,event_type,actor_id,reason_code)
      SELECT id,status,$4,cancellation_reason FROM changed
  ), queued AS (
    INSERT INTO dispatch_jobs(order_id,job_type,deduplication_key)
      SELECT id,'DISPATCH_ORDER','dispatch:'||id FROM changed WHERE status='READY'
  ), released AS (
    UPDATE assignments x SET ended_at=clock_timestamp(),end_reason=c.status FROM changed c
      WHERE x.order_id=c.id AND x.ended_at IS NULL AND c.status IN ('DELIVERED','CANCELLED')
  ) SELECT * FROM changed`,id,next,next==="CANCELLED"?reason??null:null,a.id);
  return view(updated!);
}

function verify(raw:Buffer,header:unknown,secret:string){
  if(!secret.trim())fail(503,"WEBHOOK_UNCONFIGURED");
  const match=typeof header==="string" && /^t=(\d{10}),\s*v1=([a-fA-F0-9]{64})$/.exec(header);
  if(!match || Math.abs(Math.floor(Date.now()/1000)-Number(match[1]))>300)fail(401,"INVALID_SIGNATURE");
  const expected=createHmac("sha256",secret).update(match[1]+".").update(raw).digest();
  if(!timingSafeEqual(expected,Buffer.from(match[2]!,"hex")))fail(401,"INVALID_SIGNATURE");
  let b;
  try{b=JSON.parse(raw.toString("utf8"));}catch{fail(400,"INVALID_EVENT");}
  if(typeof b?.id!=="string" || !b.id.trim() || b.id.length>200 ||
     !["payment.succeeded","payment.failed"].includes(b.type) ||
     typeof b.data?.order_id!=="string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(b.data.order_id))
    fail(400,"INVALID_EVENT");
  return {id:String(b.id),type:String(b.type),order:String(b.data.order_id),amount:money(b.data.amount)};
}

async function payment(db:Database,b:ReturnType<typeof verify>){
  const o=await load(db,b.order,true);
  if(money(Number(o.total))!==b.amount)fail(409,"AMOUNT_MISMATCH");
  const state=b.type==="payment.succeeded"?"SUCCEEDED":"FAILED";
  const ignored=o.payment_status==="SUCCEEDED"||o.payment_status===state;
  // Only an inserted provider event may advance payment state or trigger a refund.
  const inserted=await one(db,`WITH receipt AS (
    INSERT INTO payment_events(provider_event_id,order_id,event_type,amount,processing_status,processed_at)
      VALUES($1,$2,$3,$4,$5,clock_timestamp()) ON CONFLICT(provider_event_id) DO NOTHING
      RETURNING order_id,processing_status
  ), paid AS (
    UPDATE orders o SET payment_status=$6,updated_at=clock_timestamp(),version=version+1
      FROM receipt r WHERE r.order_id=o.id AND r.processing_status='PROCESSED'
      RETURNING o.id,o.status,o.payment_status
  ), logged AS (
    INSERT INTO order_events(order_id,event_type)
      SELECT id,'PAYMENT_'||payment_status FROM paid
      UNION ALL SELECT id,'REFUND_REQUIRED' FROM paid WHERE status='CANCELLED' AND payment_status='SUCCEEDED'
  ) SELECT order_id FROM receipt`,b.id,b.order,b.type,b.amount,ignored?"IGNORED":"PROCESSED",state);
  if(!inserted)fail(409,"EVENT_REPLAY");
  return {received:true,ignored};
}

export function registerOrders(app:FastifyInstance,auth:ReturnType<typeof registerAuth>,options?:AuthOptions){
  const tx=()=>options?.transaction??fail(503,"DATABASE_UNAVAILABLE");
  const all:Actor["role"][]=["CUSTOMER","RESTAURANT","RIDER","ADMIN"];
  app.post<{Body:Input}>("/api/orders",{schema:{...common,summary:"Place an order or replay its original response",
    headers:{type:"object",required:["idempotency-key"],properties:{"idempotency-key":{type:"string",minLength:1,maxLength:255}}},
    body:{type:"object",required:["restaurant_id","total"],properties:{restaurant_id:uuid,total:{type:"number"},
      delivery_location:point,delivery_lat:lat,delivery_lng:lng},
      description:"Provide delivery_location with lat and lng, or delivery_lat and delivery_lng."},
    response:{201:orderSchema}
  }},async(req,reply)=>{
    const actor=await auth(req,reply,["CUSTOMER"]);if(!actor)return reply;
    const key=String(req.headers["idempotency-key"]).trim();
    if(!key)fail(400,"KEY_REQUIRED");
    const body=await tx()(db=>create(db,actor,key,req.body));
    return reply.code(201).send(body);
  });
  app.get<{Params:Params}>("/api/orders/:id",{schema:{...common,summary:"Read an authorized order",params,response:{200:orderSchema}}},
    async(req,reply)=>{
      const actor=await auth(req,reply,all);if(!actor)return reply;
      return tx()(async db=>{
        // Read status, rider identity and the rider authorization evidence in one snapshot.
        // Keep the completed delivery identity for the authorized order receipt; never
        // treat an ended assignment as an active rider or expose it on cancelled orders.
        const o=await one(db,`SELECT o.*,a.rider_id AS assigned_rider_id FROM orders o
          LEFT JOIN LATERAL (
            SELECT rider_id FROM assignments WHERE order_id=o.id AND (
              (o.status IN ('READY','PICKED_UP') AND ended_at IS NULL)
              OR (o.status='DELIVERED' AND ended_at IS NOT NULL AND end_reason='DELIVERED')
            ) ORDER BY assigned_at DESC,id DESC LIMIT 1
          ) a ON true WHERE o.id=$1`,req.params.id)??fail(404,"ORDER_NOT_FOUND");
        const active=o.status==="READY"||o.status==="PICKED_UP";
        if(!ownerOrAdmin(o,actor)&&!(actor.role==="RIDER"&&active&&actor.id===o.assigned_rider_id))
          fail(403,"FORBIDDEN");
        return {...view(o),...(o.assigned_rider_id?{rider_id:o.assigned_rider_id}:{})};
      });
    });
  app.post<{Params:Params,Body:Change}>("/api/orders/:id/status",{schema:{...common,summary:"Advance or cancel an order",params,
    body:{type:"object",required:["status"],properties:{status:{type:"string",enum:["ACCEPTED","READY","PICKED_UP","DELIVERED","CANCELLED"]},
      reason:{type:"string",maxLength:500}}},response:{200:orderSchema}
  }},async(req,reply)=>{
    const actor=await auth(req,reply,["CUSTOMER","RESTAURANT","RIDER"]);if(!actor)return reply;
    const result=await tx()(db=>change(db,req.params.id,actor,req.body));
    if(req.body.status==="READY")options?.dispatch?.wake();
    return result;
  });

  // Scope the raw parser to this route. Verify bytes before parsing or altering JSON.
  app.register(async hooks=>{
    hooks.removeContentTypeParser("application/json");
    hooks.addContentTypeParser("application/json",{parseAs:"buffer"},(_req,body,done)=>done(null,body));
    const problem=(description:string)=>({
      description,type:"object",required:["error"],properties:{
        error:{type:"object",required:["code","message","request_id"],properties:{
          code:{type:"string"},message:{type:"string"},request_id:{type:"string"}
        }}
      }
    });
    hooks.post<{Body:Buffer}>("/api/payments/webhook",{bodyLimit:16384,schema:{
      tags:["Payments"],summary:"Verify a signed payment event",
      description:"X-Signature: t=<unix seconds>,v1=<HMAC-SHA256 hex over t.rawBody>. Required. Accepts payment.succeeded and payment.failed. Sign the exact bytes. Timestamp tolerance is 300 seconds in either direction. The JSON id is the provider event ID.",
      headers:{type:"object",properties:{"x-signature":{type:"string"}}},
      body:{description:"Signed JSON",examples:[{id:"evt_1",type:"payment.succeeded",data:{order_id:"replace-with-order-uuid",amount:450}}]},
      response:{200:{type:"object",properties:{received:{type:"boolean"},ignored:{type:"boolean"}}},
        400:problem("Malformed event or invalid amount (INVALID_EVENT or INVALID_AMOUNT)."),
        401:problem("INVALID_SIGNATURE for missing, invalid or more than 300 seconds old or ahead."),
        404:problem("ORDER_NOT_FOUND for an unknown order."),
        409:problem("EVENT_REPLAY for a duplicate event ID. No second payment is applied. AMOUNT_MISMATCH for a different total."),
        415:problem("JSON content type required."),
        503:problem("WEBHOOK_UNCONFIGURED or DATABASE_UNAVAILABLE.")
      }
    }},async req=>{
      if(!Buffer.isBuffer(req.body))fail(415,"JSON_REQUIRED");
      const b=verify(req.body,req.headers["x-signature"],options?.paymentSecret??"");
      return tx()(db=>payment(db,b));
    });
  });
}
