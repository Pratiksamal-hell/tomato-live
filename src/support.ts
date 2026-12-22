import type {FastifyInstance} from "fastify";
import type {AuthOptions,Database,registerAuth} from "./auth.js";
import {OrderError} from "./orders.js";
import {snapshot} from "./tracking.js";
import {classify} from "./intent.js";
import type {Locations} from "./location.js";

type Row=Record<string,unknown>;
type Question={order_id:string,question?:string,message?:string};
type Signal="FRESH"|"STALE"|"UNAVAILABLE"|"NONE";
const help="I can check your order status, estimated delivery time or a possible delay.";
const stages:Record<string,string>={
  PLACED:"Your order has been placed.",
  ACCEPTED:"The restaurant has accepted your order.",
  READY:"Your order is ready for pickup.",
  PICKED_UP:"The rider has picked up your order.",
  DELIVERED:"Your order has been delivered.",
  CANCELLED:"Your order was cancelled."
};

// The caller's identity always comes from the verified token. The model cannot set tool arguments.
function supportTools(db:Database,locations:Locations|undefined,owner:string,id:string){
  const calls:string[]=[];
  async function get_order(){
    calls.push("get_order");
    const {rows}=await db.query(`SELECT o.id,o.status,o.payment_status,o.delivery_lat,o.delivery_lng,
      r.latitude,r.longitude,a.rider_id,
      EXISTS(SELECT 1 FROM dispatch_offers d WHERE d.order_id=o.id AND d.status='PENDING'
        AND d.expires_at>clock_timestamp()) AS offered,
      EXISTS(SELECT 1 FROM dispatch_offers d WHERE d.order_id=o.id AND d.status='EXPIRED') AS expired
      FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
      LEFT JOIN assignments a ON a.order_id=o.id AND a.ended_at IS NULL
      WHERE o.id=$1 AND o.customer_id=$2`,[id,owner]);
    if(!rows[0])throw new OrderError(404,"ORDER_NOT_FOUND");
    return rows[0];
  }
  async function get_tracking(order:Row){
    calls.push("get_tracking");
    const rider=String(order.rider_id??"");
    let signal:Signal="NONE";
    let fix;
    if(rider){
      try{
        if(!locations?.positions)throw Error();
        fix=(await locations.positions([rider])).get(rider);
        signal="STALE";
      }catch{signal="UNAVAILABLE";}
    }
    const data=snapshot(order,fix);
    if(data.rider_location)signal="FRESH";
    return {signal,eta:data.eta_minutes,seconds:data.eta_seconds};
  }
  function classify_delay(order:Row,signal:Signal){
    calls.push("classify_delay");
    return diagnose(order,signal);
  }
  return {get_order,get_tracking,classify_delay,calls};
}

// These codes describe observed conditions. No promised deadline is stored.
export function diagnose(o:Row,signal:Signal){
  const result=(code:string,detail:string)=>({code,detail});
  if(o.status==="DELIVERED"||o.status==="CANCELLED")
    return result("CLOSED","The records do not establish a past delay cause.");
  if(o.payment_status==="FAILED")return result("PAYMENT_FAILED","The payment failed.");
  if(o.payment_status==="PENDING")return result("PAYMENT_PENDING","Payment confirmation is pending.");
  if(o.status==="PLACED")return result("AWAITING_RESTAURANT","The restaurant has not accepted the order yet.");
  if(o.status==="ACCEPTED")return result("AWAITING_READY","The restaurant has not marked the order ready yet.");
  if(o.status==="READY"&&!o.rider_id){
    if(o.offered)return result("OFFER_PENDING","A rider has an open offer and has not accepted yet.");
    if(o.expired)return result("OFFER_EXPIRED","A rider offer expired. No rider is currently assigned.");
    return result("AWAITING_RIDER","No rider is assigned yet.");
  }
  if(signal==="UNAVAILABLE")return result("TRACKING_UNAVAILABLE","Live tracking is temporarily unavailable.");
  if(signal==="STALE")return result("NO_RECENT_LOCATION","There is no recent rider location.");
  if(o.status==="READY")return result("AWAITING_PICKUP","A rider is assigned and pickup is pending.");
  return result("UNKNOWN","There is no confirmed reason for a delay.");
}

async function answer(db:Database,locations:Locations|undefined,owner:string,id:string,text:string){
  const start=performance.now();
  const intent=classify(text);
  const tools=supportTools(db,locations,owner,id);
  const order=await tools.get_order();
  const status=String(order.status);
  const stage=stages[status];
  if(!stage)throw new OrderError(503,"SUPPORT_UNAVAILABLE");
  const track=intent==="OTHER"?undefined:await tools.get_tracking(order);
  const delay=intent==="DELAY"&&track?tools.classify_delay(order,track.signal):undefined;
  const parts=[stage];
  if(delay)parts.push(delay.detail);
  else if(intent==="TRACK" && status==="READY")parts.push(order.rider_id?"A rider is assigned.":"No rider is assigned yet.");
  if(track?.seconds && track.seconds<60)parts.push("Estimated delivery in less than a minute.");
  else if(track?.eta)parts.push("Estimated delivery in about "+track.eta+(track.eta===1?" minute.":" minutes."));
  else if(track && !["DELIVERED","CANCELLED"].includes(status))parts.push("A delivery estimate is currently unavailable.");
  const mode="local_naive_bayes";
  const response={order_id:order.id,intent,status,answer:intent==="OTHER"?help:parts.join(" "),
    eta_minutes:track?.eta??null,delay_reason:delay?.code??null,tools_called:tools.calls,response_mode:mode};
  // Only structured metadata is persisted, never the question, GPS coordinates or token.
  await db.query(`INSERT INTO support_audits(order_id,customer_id,intent,tools_called,delay_reason,
    response_mode,grounding_passed,latency_ms) VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8)`,
    [id,owner,intent,JSON.stringify(tools.calls),response.delay_reason,mode,
      order.id===id && response.status===order.status && (intent==="OTHER"||response.answer.startsWith(stage)),
      Math.round(performance.now()-start)]);
  return response;
}

export function registerSupport(app:FastifyInstance,auth:ReturnType<typeof registerAuth>,options?:AuthOptions){
  const input={type:"string",minLength:1,maxLength:500,pattern:"\\S"};
  const str={type:"string"};
  app.post<{Body:Question}>("/api/support/ask",{schema:{
    tags:["Support"],summary:"Ask about your order, ETA or a delay",
    description:"Send order_id and question (or message). A local classifier selects read-only tools. Delay codes report observed conditions. No promised delivery deadline is assumed.",
    security:[{bearerAuth:[]}],
    body:{type:"object",required:["order_id"],additionalProperties:false,
      properties:{order_id:{type:"string",format:"uuid"},question:input,message:input},
      oneOf:[{required:["question"]},{required:["message"]}]},
    response:{200:{type:"object",properties:{order_id:str,intent:str,status:str,answer:str,
      eta_minutes:{type:"integer",nullable:true},delay_reason:{type:"string",nullable:true},
      tools_called:{type:"array",items:str},response_mode:str}}}
  }},async(req,reply)=>{
    const actor=await auth(req,reply,["CUSTOMER"]);if(!actor)return reply;
    if(!options?.db)throw new OrderError(503,"SUPPORT_UNAVAILABLE");
    return answer(options.db,options.dispatch?.locations,actor.id,req.body.order_id.toLowerCase(),
      req.body.question??req.body.message!);
  });
}
