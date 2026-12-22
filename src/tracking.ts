import type {FastifyInstance} from "fastify";
import type {ServerResponse} from "node:http";
import {decodeJwt} from "jose";
import type {AuthOptions,registerAuth} from "./auth.js";
import type {Fix} from "./location.js";
import {OrderError} from "./orders.js";

type Point={lat:number,lng:number};
type Row=Record<string,unknown>;
export function km(a:Point,b:Point){
  const rad=Math.PI/180;
  const h=Math.sin((a.lat-b.lat)*rad/2)**2+
    Math.cos(a.lat*rad)*Math.cos(b.lat*rad)*Math.sin((a.lng-b.lng)*rad/2)**2;
  return 12742*Math.asin(Math.sqrt(Math.min(1,h)));
}
export function etaMinutes(seconds:number|null){
  if(seconds===null||seconds===0)return seconds;
  return Math.max(1,Math.round(seconds/60));
}
export function snapshot(o:Row,fix?:Fix,now=Date.now()){
  const status=String(o.status);
  const done=status==="DELIVERED"||status==="CANCELLED";
  const rider_id=done?null:o.rider_id??null;
  const live=rider_id && fix && now-fix.seen>=-5000 && now-fix.seen<60000?fix:null;
  let eta_seconds:number|null=status==="DELIVERED"?0:null;
  if(live){
    const pickup={lat:Number(o.latitude),lng:Number(o.longitude)};
    const destination={lat:Number(o.delivery_lat),lng:Number(o.delivery_lng)};
    const picked=status==="PICKED_UP";
    const distance=picked?km(live,destination):km(live,pickup)+km(pickup,destination);
    // 25 km/h with a 25% allowance for indirect roads, plus 2 minutes for pickup.
    eta_seconds=Math.max(1,Math.ceil(distance*1.25*3600/25))+(picked?0:120);
  }
  return {order_id:o.id,status,rider_id,rider_location:live?
    {lat:live.lat,lng:live.lng,updated_at:new Date(live.seen).toISOString()}:null,
    eta_seconds,eta_minutes:etaMinutes(eta_seconds)};
}

type Client={rider:string|null,id:string,owner:string,out:ServerResponse,expires:number,last:string,sent:number};
const query=`SELECT o.id,o.customer_id,o.status,o.delivery_lat,o.delivery_lng,
  r.latitude,r.longitude,a.rider_id FROM orders o
  JOIN users u ON u.id=o.customer_id AND u.is_active
  JOIN restaurants r ON r.id=o.restaurant_id
  LEFT JOIN assignments a ON a.order_id=o.id AND a.ended_at IS NULL
  WHERE o.id=ANY($1::uuid[])`;

export function registerTracking(app:FastifyInstance,auth:ReturnType<typeof registerAuth>,options?:AuthOptions){
  const clients=new Set<Client>();
  let busy=false,again=false,closing=false;
  function close(c:Client){
    clients.delete(c);
    c.out.end();
  }
  function send(c:Client,row:Row,fix?:Fix){
    if(!clients.has(c))return;
    const now=Date.now();
    if(c.expires<=now||row.customer_id!==c.owner||c.out.destroyed)return close(c);
    const data=snapshot(row,fix,now);
    const json=JSON.stringify(data);
    if(json===c.last && now-c.sent<12000)return;
    const frame=json===c.last?": keep-alive\n\n":"data: "+json+"\n\n";
    c.last=json;c.sent=now;
    if(!c.out.write(frame)||data.status==="DELIVERED"||data.status==="CANCELLED")close(c);
  }
  // One database query per refresh across all subscribers. Only fetch active rider fixes.
  async function refresh(){
    if(!clients.size||closing||!options?.db)return;
    if(busy){again=true;return;}
    busy=true;
    const batch=[...clients];
    try{
      const ids=[...new Set(batch.map(c=>c.id))];
      // Read GPS first so that a later DB snapshot authorizes sharing that fix.
      const riders=[...new Set(batch.flatMap(c=>c.rider?[c.rider]:[]))];
      const locations=options.dispatch?.locations;
      const fixes=await locations?.positions?.(riders).catch(()=>undefined);
      const {rows}=await options.db.query(query,[ids]);
      const orders=new Map(rows.map(o=>[o.id,o]));
      for(const c of batch){
        const row=orders.get(c.id);
        if(!row)close(c);
        else{
          const rider=row.rider_id?String(row.rider_id):null;
          if(rider!==c.rider && rider)again=true;
          c.rider=rider;
          send(c,row,fixes?.get(String(row.rider_id)));
        }
      }
    }catch{
      for(const c of batch)close(c);
    }finally{
      busy=false;
      if(again){again=false;setImmediate(refresh);}
    }
  }
  const timer=setInterval(refresh,1500);
  timer.unref();
  app.addHook("preClose",async()=>{
    closing=true;clearInterval(timer);
    for(const c of clients)close(c);
  });
  app.addHook("onResponse",async(req,reply)=>{
    if(clients.size && req.method==="POST" && reply.statusCode<300 &&
      /\/(status|accept)$/.test(req.routeOptions.url??""))void refresh();
  });
  app.get<{Params:{id:string}}>("/api/orders/:id/track",{exposeHeadRoute:false,schema:{
    tags:["Tracking"],summary:"Stream your order and rider ETA over SSE",
    description:"Use fetch with the customer Bearer token. Each data frame is a full JSON snapshot with order_id, status, rider_id, rider_location, eta_seconds and eta_minutes. Unavailable estimates are null. Reconnect for the current snapshot. Delivery and cancellation end the stream.",
    security:[{bearerAuth:[]}],params:{type:"object",required:["id"],properties:{id:{type:"string",format:"uuid"}}},
    response:{200:{description:"Server-sent events",content:{"text/event-stream":{schema:{type:"string"}}}}}
  }},async(req,reply)=>{
    const actor=await auth(req,reply,["CUSTOMER"]);if(!actor)return reply;
    if(!options?.db)throw new OrderError(503,"TRACKING_UNAVAILABLE");
    const id=req.params.id.toLowerCase();
    const row=(await options.db.query(query,[[id]])).rows[0];
    if(!row)throw new OrderError(404,"ORDER_NOT_FOUND");
    if(row.customer_id!==actor.id)throw new OrderError(403,"FORBIDDEN");
    // The authorization step verified this signature and expiration.
    const expires=Number(decodeJwt(req.headers.authorization!.slice(7)).exp)*1000;
    if(closing||clients.size>=1000)throw new OrderError(503,"TRACKING_BUSY");
    const out=reply.raw;
    reply.hijack();
    if(out.destroyed)return;
    out.writeHead(200,{"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"no-store, no-transform",
      "X-Accel-Buffering":"no","X-Request-ID":req.id});
    out.flushHeaders();
    const c:Client={rider:row.rider_id?String(row.rider_id):null,id,owner:actor.id,out,expires,last:"",sent:0};
    clients.add(c);
    out.once("close",()=>clients.delete(c));
    out.once("error",()=>clients.delete(c));
    if(row.rider_id)void refresh();
    else send(c,row);
  });
}
