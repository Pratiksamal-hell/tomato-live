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
 ORDER BY available_at,id LIMIT 3 FOR UPDATE SKIP LOCKED
), claimed AS (
 UPDATE dispatch_jobs j SET status='PROCESSING',lease_token=gen_random_uuid(),
 lease_until=clock_timestamp()+interval '25 seconds', attempts=attempts+1
 FROM due WHERE j.id=due.id RETURNING j.*
)
SELECT c.*,r.latitude,r.longitude FROM claimed c JOIN orders o ON o.id=c.order_id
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
  // Lock one rider at a time. Prefer untried riders, then rotate oldest offers first.
  const candidate=await first(db,`SELECT r.id,c.meters,c.seen FROM
    jsonb_to_recordset($1::jsonb) c(id uuid,meters integer,seen bigint)
    JOIN riders r ON r.id=c.id JOIN users u ON r.id=u.id
    WHERE r.is_available AND u.is_active AND ${free}
    ORDER BY (SELECT max(attempt_number) FROM dispatch_offers WHERE order_id=$2 AND rider_id=r.id)
      ASC NULLS FIRST,c.meters,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`,JSON.stringify(points),j.order_id);
  if(!candidate){
    debug("no available slot",points.length,"nearby");
    return points.length && Number(j.attempts)<=2 ? 0.4 : Math.min(10,2+Number(j.attempts));
  }
  // Use the same application clock as GPS writes, including after lock acquisition.
  if(Number(candidate.seen)<=Date.now()-60000){debug("stale ping");return 1;}
  // READ COMMITTED gives this second statement a new snapshot after any lock wait.
  const offer=await first(db,`INSERT INTO dispatch_offers(order_id,rider_id,distance_meters,attempt_number)
    SELECT $1,r.id,$3,1+COALESCE((SELECT max(attempt_number) FROM dispatch_offers WHERE order_id=$1),0)
    FROM riders r JOIN users u ON r.id=u.id WHERE r.id=$2 AND u.is_active AND r.is_available
    AND ${free}
    RETURNING id`,j.order_id,candidate.id,candidate.meters);
  if(!offer){debug("slot taken, retrying");return 0.2;}
  await db.query(`INSERT INTO dispatch_jobs(order_id,offer_id,job_type,available_at,deduplication_key)
    SELECT order_id,id,'EXPIRE_OFFER',expires_at,'expire:'||id FROM dispatch_offers WHERE id=$1`,[offer.id]);
  await event(db,j.order_id,"OFFERED",candidate.id);
  return 0;
}

export class Dispatcher {
  private timer:NodeJS.Timeout|undefined;
  private running:Promise<void>|undefined;
  private dirty=false;
  private enabled=false;
  constructor(private db:Database,private tx:Transaction,readonly locations:Locations){}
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
    await Promise.all(jobs.map(async j=>{
      let stage="geo";
      try{
        // No Redis requests inside a PostgreSQL transaction.
        const points=j.offer_id?[]:await this.locations.nearby(Number(j.latitude),Number(j.longitude));
        stage="database";
        debug(j.job_type,"attempt",j.attempts,"nearby",points.length);
        await this.tx(async db=>{
          const order=await first(db,"SELECT status FROM orders WHERE id=$1 FOR UPDATE",j.order_id);
          if(!await first(db,"SELECT id FROM dispatch_jobs WHERE id=$1 AND lease_token=$2 FOR UPDATE",j.id,j.lease_token))return;
          if(order?.status==="READY"){
            if(j.offer_id)await expire(db,j);
            else if(!await first(db,`SELECT 1 FROM assignments WHERE order_id=$1 AND ended_at IS NULL
              UNION ALL SELECT 1 FROM dispatch_offers WHERE order_id=$1 AND status='PENDING'`,j.order_id)){
              const delay=await reserve(db,j,points);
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
  async offers(id:string){
    const {rows}=await this.db.query(`SELECT id AS offer_id,order_id FROM dispatch_offers
      WHERE rider_id=$1 AND status='PENDING' AND expires_at>clock_timestamp() ORDER BY expires_at`,[id]);
    return {offers:rows};
  }
  async accept(id:string,offer:string){
    return this.tx(async db=>{
      const ref=await first(db,"SELECT order_id FROM dispatch_offers WHERE id=$1 AND rider_id=$2",offer,id);
      if(!ref)throw new OrderError(404,"OFFER_NOT_FOUND");
      const order=await first(db,"SELECT status FROM orders WHERE id=$1 FOR UPDATE",ref.order_id);
      const rider=await first(db,"SELECT capacity,is_available FROM riders WHERE id=$1 FOR UPDATE",id);
      if(order?.status!=="READY" || !rider?.is_available)throw new OrderError(409,"OFFER_UNAVAILABLE");
      await db.query("SELECT id FROM dispatch_offers WHERE id=$1 FOR UPDATE",[offer]);
      const accepted=await first(db,`UPDATE dispatch_offers SET status='ACCEPTED',responded_at=clock_timestamp()
        WHERE id=$1 AND status='PENDING' AND expires_at>clock_timestamp()
        AND (SELECT count(*) FROM assignments WHERE rider_id=$2 AND ended_at IS NULL)<$3
        RETURNING id`,offer,id,rider.capacity);
      if(!accepted)throw new OrderError(409,"OFFER_UNAVAILABLE");
      await db.query("INSERT INTO assignments(order_id,rider_id,offer_id) VALUES($1,$2,$3)",[ref.order_id,id,offer]);
      await db.query(`UPDATE dispatch_jobs SET status='COMPLETED',lease_until=NULL,lease_token=NULL,
        completed_at=clock_timestamp() WHERE offer_id=$1 AND status IN ('PENDING','PROCESSING')`,[offer]);
      await event(db,ref.order_id,"ASSIGNED",id);
      return {order_id:ref.order_id,rider_id:id,offer_id:offer,status:"ACCEPTED"};
    });
  }
}
