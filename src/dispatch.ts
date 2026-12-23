import {dispatchPolicy,planPair} from "./routes.js";
import type {Database} from "./auth.js";
import type {Locations,Candidate} from "./location.js";
import {OrderError,type Transaction} from "./orders.js";

const debug=(...args:unknown[])=>{if(process.env.DISPATCH_DEBUG==="true")console.log("[dispatch]",...args);};
function diagnostic(e:unknown){
  const code=(e as {code?:unknown})?.code;
  if(typeof code==="string" && /^[A-Z0-9]{5}$/.test(code))return code;
  if(e instanceof Error && /^(HTTP_[0-9]{3}|COMMAND_FAILED|QUOTA|AUTH_FAILED|GEO_RESPONSE|MISSING_TOKEN|MISSING_URL)$/.test(e.message))return e.message;
  return e instanceof Error && e.name==="TimeoutError"?"TIMEOUT":"UNAVAILABLE";
}
type Row=Record<string,unknown>;
async function first(db:Database,sql:string,...args:unknown[]){
  return (await db.query(sql,args)).rows[0];
}
const free=`r.capacity > (SELECT count(*) FROM assignments a WHERE a.rider_id=r.id AND ended_at IS NULL)
 + (SELECT count(*) FROM dispatch_offers d WHERE d.rider_id=r.id AND d.status='PENDING'
    AND d.expires_at>clock_timestamp())`;
const claim=`WITH due AS (
 SELECT id FROM dispatch_jobs WHERE (status='PENDING' AND available_at<=clock_timestamp())
 OR (status='PROCESSING' AND lease_until<=clock_timestamp())
 ORDER BY available_at,id LIMIT 4 FOR UPDATE SKIP LOCKED
), claimed AS (
 UPDATE dispatch_jobs j SET status='PROCESSING',lease_token=gen_random_uuid(),
 lease_until=clock_timestamp()+interval '25 seconds', attempts=attempts+1
 FROM due WHERE j.id=due.id RETURNING j.*
)
SELECT c.*,r.latitude,r.longitude,
  (SELECT count(*) FROM orders waiting WHERE waiting.restaurant_id=o.restaurant_id AND waiting.status='READY'
   AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.order_id=waiting.id AND a.ended_at IS NULL)) AS backlog
FROM claimed c JOIN orders o ON o.id=c.order_id
JOIN restaurants r ON r.id=o.restaurant_id`;

async function event(db:Database,order:unknown,type:string,rider:unknown){
  await db.query("INSERT INTO order_events(order_id,event_type,metadata) VALUES($1,$2,jsonb_build_object('rider_id',$3::uuid))",[order,type,rider]);
}
async function retry(db:Database,j:Row,seconds:number){
  await db.query(`UPDATE dispatch_jobs SET status='PENDING',lease_until=NULL,lease_token=NULL,
    available_at=clock_timestamp()+$3::float8*interval '1 second' WHERE id=$1 AND lease_token=$2`,
    [j.id,j.lease_token,seconds]);
}
async function expire(db:Database,j:Row){
  const offer=await first(db,`UPDATE dispatch_offers SET status='EXPIRED',responded_at=clock_timestamp()
    WHERE id=$1 AND status='PENDING' AND expires_at<=clock_timestamp() RETURNING rider_id`,j.offer_id);
  if(!offer)return;
  await event(db,j.order_id,"OFFER_EXPIRED",offer.rider_id);
  await db.query(`INSERT INTO dispatch_jobs(order_id,job_type,deduplication_key)
    VALUES($1,'RETRY_DISPATCH',$2) ON CONFLICT DO NOTHING`,[j.order_id,"dispatch:"+j.order_id]);
}
async function reserve(db:Database,j:Row,points:Candidate[]){
  // The order lock is already held. Take a new snapshot for the assignment checks.
  const online=points.filter(p=>p.seen>Date.now()-60000);
  const policy=dispatchPolicy(Number(j.backlog),online);
  const fresh=online.filter(p=>p.meters<=policy.radius);
  // Lock one rider at a time. Prefer untried riders, then rotate oldest offers first.
  const candidate=await first(db,`WITH eligible AS (
    SELECT NOT EXISTS(SELECT 1 FROM assignments WHERE order_id=$2 AND ended_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM dispatch_offers WHERE order_id=$2 AND status='PENDING') AS ok
  )
  SELECT e.ok,p.* FROM eligible e LEFT JOIN LATERAL (
    SELECT r.id,c.meters,c.seen FROM
    jsonb_to_recordset($1::jsonb) c(id uuid,meters integer,seen bigint)
    JOIN riders r ON r.id=c.id JOIN users u ON r.id=u.id
    WHERE e.ok AND r.is_available AND u.is_active AND ${free}
    ORDER BY (SELECT max(attempt_number) FROM dispatch_offers WHERE order_id=$2 AND rider_id=r.id)
      ASC NULLS FIRST,c.meters,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
  ) p ON true`,JSON.stringify(fresh),j.order_id);
  if(!candidate?.ok)return 0;
  if(!candidate.id){
    debug("no available slot",points.length,"nearby");
    return points.length && Number(j.attempts)<=2 ? 0.4 : Math.min(10,2+Number(j.attempts));
  }
  // Use the same application clock as GPS writes, including after lock acquisition.
  if(Number(candidate.seen)<=Date.now()-60000){debug("stale ping");return 1;}
  // READ COMMITTED gives this second statement a new snapshot after any lock wait.
  const offer=await first(db,`WITH reserved AS (
    INSERT INTO dispatch_offers(order_id,rider_id,distance_meters,attempt_number)
    SELECT $1,r.id,$3,1+COALESCE((SELECT max(attempt_number) FROM dispatch_offers WHERE order_id=$1),0)
    FROM riders r JOIN users u ON r.id=u.id WHERE r.id=$2 AND u.is_active AND r.is_available
    AND ${free}
    RETURNING id,order_id,rider_id,expires_at
  ), expiry AS (
    INSERT INTO dispatch_jobs(order_id,offer_id,job_type,available_at,deduplication_key)
    SELECT order_id,id,'EXPIRE_OFFER',expires_at,'expire:'||id FROM reserved
  ), logged AS (
    INSERT INTO order_events(order_id,event_type,metadata)
    SELECT order_id,'OFFERED',jsonb_build_object('rider_id',rider_id,'surge',$5::boolean,'radius_m',$6::int) FROM reserved
  )
  UPDATE dispatch_jobs SET status='COMPLETED',completed_at=clock_timestamp(),
    lease_until=NULL,lease_token=NULL WHERE id=$4 AND EXISTS(SELECT 1 FROM reserved)
    RETURNING id`,j.order_id,candidate.id,candidate.meters,j.id,policy.surge,policy.radius);
  if(!offer){debug("slot taken, retrying");return 0.2;}
  return null; // Offer, expiry job, event and completion were written together.

}

function stops(orders:Row[]){
  const pickup=orders[0]!;
  const pending=orders.filter(o=>o.status==="READY");
  return {batched:orders.length===2,stops:[
    ...(pending.length?[{type:"PICKUP",restaurant_id:pickup.restaurant_id,order_ids:pending.map(o=>o.id),
      lat:pickup.latitude,lng:pickup.longitude}]:[]),
    ...orders.map(o=>({type:"DROP_OFF",order_id:o.id,lat:o.delivery_lat,lng:o.delivery_lng}))
  ]};
}

// Pool concurrent polls for a few milliseconds. Each caller receives only its own rows.
// Swap out the pending list before querying so a later poll never joins a stale read.
type OfferView={offer_id:string,order_id:string};
export function offerReader(db:Database){
  type Waiter={id:string,resolve:(result:{offers:OfferView[]})=>void,reject:(e:unknown)=>void};
  let pending:Waiter[]=[];
  async function flush(){
    const batch=pending;
    pending=[];
    try{
      const ids=[...new Set(batch.map(w=>w.id))];
      const {rows}=await db.query(`SELECT d.rider_id,d.id AS offer_id,d.order_id
        FROM dispatch_offers d JOIN users u ON u.id=d.rider_id
        WHERE d.rider_id=ANY($1::uuid[]) AND d.status='PENDING'
          AND d.expires_at>clock_timestamp() AND u.is_active AND u.is_evaluation AND u.role='RIDER'
        ORDER BY d.expires_at,d.id`,[ids]);
      const byRider=new Map<string,OfferView[]>();
      for(const row of rows){
        const key=String(row.rider_id);
        const list=byRider.get(key)??[];
        list.push({offer_id:String(row.offer_id),order_id:String(row.order_id)});
        byRider.set(key,list);
      }
      for(const w of batch)w.resolve({offers:byRider.get(w.id)??[]});
    }catch(error){
      for(const w of batch)w.reject(error);
    }
  }
  return (id:string)=>new Promise<{offers:OfferView[]}>((resolve,reject)=>{
    pending.push({id,resolve,reject});
    if(pending.length===1)setTimeout(flush,5);
  });
}

export class Dispatcher {
  private timer:NodeJS.Timeout|undefined;
  private running:Promise<void>|undefined;
  private dirty=false;
  private enabled=false;
  readonly offers:ReturnType<typeof offerReader>;
  constructor(private db:Database,private tx:Transaction,readonly locations:Locations){this.offers=offerReader(db);}
  start(){this.enabled=true;this.wake();}
  async stop(){this.enabled=false;clearTimeout(this.timer);await this.running;}
  wake(){
    if(!this.enabled)return;
    if(this.running){this.dirty=true;return;}
    this.schedule(0);
  }
  private schedule(delay:number){
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>{this.running=this.drain();},delay);
    this.timer.unref();
  }
  private async drain(){
    let delay:number|undefined;
    try{
      while(this.enabled && await this.batch()){}
      const next=await first(this.db,`SELECT extract(epoch FROM
        (min(coalesce(lease_until,available_at))-clock_timestamp()))*1000 AS ms
        FROM dispatch_jobs WHERE status IN ('PENDING','PROCESSING')`);
      if(next && next.ms!==null)delay=Math.max(10,Math.ceil(Number(next.ms)));
    }catch(e){console.warn("[dispatch] queue unavailable",diagnostic(e));delay=5000;}
    finally{
      this.running=undefined;
      if(this.dirty){delay=0;this.dirty=false;}
      if(this.enabled && delay!==undefined)this.schedule(delay);
    }
  }
  async batch(){
    const jobs=(await this.db.query(claim,[])).rows;
    // Share a single in-flight search only inside this batch at exactly the same coordinates.
    const searches=new Map<string,Promise<Candidate[]>>();
    const nearby=(j:Row)=>{
      const radius=Number(j.backlog)>=3?8000:5000;
      const key=String(j.latitude)+","+String(j.longitude)+","+radius;
      let pending=searches.get(key);
      if(!pending){
        pending=this.locations.nearby(Number(j.latitude),Number(j.longitude),radius);
        searches.set(key,pending);
      }
      return pending;
    }
    await Promise.all(jobs.map(async j=>{
      let stage="geo";
      try{
        // No Redis requests inside a PostgreSQL transaction.
        const points=j.offer_id?[]:await nearby(j);
        stage="database";
        debug(j.job_type,"attempt",j.attempts,"nearby",points.length);
        await this.tx(async db=>{
          // Lock the order before its leased job, in the same order as cancellation.
          const order=await first(db,`WITH locked AS MATERIALIZED (
            SELECT id,status FROM orders WHERE id=$1 FOR UPDATE
          )
          SELECT locked.status FROM locked JOIN dispatch_jobs j ON j.order_id=locked.id
            WHERE j.id=$2 AND j.lease_token=$3 FOR UPDATE OF j`,j.order_id,j.id,j.lease_token);
          if(!order)return;
          if(order.status==="READY"){
            if(j.offer_id)await expire(db,j);
            else{
              const delay=await reserve(db,j,points);
              if(delay===null)return;
              if(delay)return retry(db,j,delay);
            }
          }
          await db.query(`UPDATE dispatch_jobs SET status='COMPLETED',completed_at=clock_timestamp(),
            lease_until=NULL,lease_token=NULL WHERE id=$1`,[j.id]);
        });
        debug("transaction finished",j.job_type);
      }catch(e){
        console.warn("[dispatch] job deferred",stage,diagnostic(e));
        await retry(this.db,j,5).catch(()=>{}); // Lease recovery covers a disconnected database.
      }
    }));
    return jobs.length;
  }
  async route(id:string){
    const {rows}=await this.db.query(`SELECT o.id,o.restaurant_id,o.status,o.delivery_lat,o.delivery_lng,
      r.latitude,r.longitude,ev.metadata AS pair FROM assignments a
      JOIN orders o ON o.id=a.order_id JOIN restaurants r ON r.id=o.restaurant_id
      LEFT JOIN LATERAL (SELECT metadata FROM order_events e WHERE e.order_id=o.id
        AND e.event_type='BATCHED' AND e.metadata->>'rider_id'=$1::text ORDER BY e.id DESC LIMIT 1) ev ON true
      WHERE a.rider_id=$1::uuid AND a.ended_at IS NULL ORDER BY a.assigned_at,o.id`,[id]);
    const remaining=new Map(rows.map(o=>[o.id,o]));
    const routes=[];
    for(const row of rows){
      const pair=row.pair as Row|null;
      if(pair && remaining.has(pair.first) && remaining.has(pair.second)){
        routes.push(stops([remaining.get(pair.first)!,remaining.get(pair.second)!]));
        remaining.delete(pair.first);remaining.delete(pair.second);
      }
    }
    for(const row of remaining.values())routes.push(stops([row]));
    return {routes};
  }
  async accept(id:string,offer:string){
    return this.tx(async db=>{
      const ref=await first(db,`SELECT o.id AS order_id,o.status FROM orders o
        JOIN dispatch_offers d ON d.order_id=o.id WHERE d.id=$1 AND d.rider_id=$2 FOR UPDATE OF o`,offer,id);
      if(!ref)throw new OrderError(404,"OFFER_NOT_FOUND");
      if(ref.status!=="READY")throw new OrderError(409,"OFFER_UNAVAILABLE");
      const rider=await first(db,`WITH locked AS MATERIALIZED (
        SELECT id,capacity FROM riders WHERE id=$1 AND is_available FOR UPDATE
      ) SELECT r.capacity FROM locked r JOIN dispatch_offers d ON d.rider_id=r.id
        WHERE d.id=$2 FOR UPDATE OF d`,id,offer);
      if(!rider)throw new OrderError(409,"OFFER_UNAVAILABLE");
      // Test the deadline after all locks. A losing request writes nothing.
      const accepted=await first(db,`WITH won AS (
        UPDATE dispatch_offers SET status='ACCEPTED',responded_at=clock_timestamp()
        WHERE id=$1 AND status='PENDING' AND expires_at>clock_timestamp()
        AND (SELECT count(*) FROM assignments WHERE rider_id=$2 AND ended_at IS NULL)<$3
        RETURNING id,order_id,rider_id
      ), retired AS (
        UPDATE dispatch_jobs SET status='COMPLETED',lease_until=NULL,lease_token=NULL,
          completed_at=clock_timestamp() WHERE offer_id IN (SELECT id FROM won) AND status IN ('PENDING','PROCESSING')
      ), logged AS (
        INSERT INTO order_events(order_id,event_type,metadata)
        SELECT order_id,'ASSIGNED',jsonb_build_object('rider_id',rider_id) FROM won
      )
      , assigned AS (
        INSERT INTO assignments(order_id,rider_id,offer_id)
          SELECT order_id,rider_id,id FROM won RETURNING order_id,rider_id
      )
      SELECT (SELECT jsonb_agg(info) FROM (
        SELECT o.id,o.restaurant_id,o.status,o.delivery_lat,o.delivery_lng,r.latitude,r.longitude
        FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
        WHERE o.id=assigned.order_id OR o.id IN
          (SELECT order_id FROM assignments WHERE rider_id=assigned.rider_id AND ended_at IS NULL)
      ) info) AS orders FROM assigned`,offer,id,rider.capacity);
      if(!accepted)throw new OrderError(409,"OFFER_UNAVAILABLE");
      // The assigned rider is locked, so pickup, cancellation and another acceptance serialize here.
      const pair=planPair(accepted.orders as Row[]);
      if(pair)await db.query(`INSERT INTO order_events(order_id,event_type,metadata)
        VALUES($1,'BATCHED',$2::jsonb)`,
        [ref.order_id,JSON.stringify({...pair,rider_id:id})]);
      return {order_id:ref.order_id,rider_id:id,offer_id:offer,status:"ACCEPTED"};
    });
  }
}
