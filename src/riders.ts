import type {FastifyInstance} from "fastify";
import type {registerAuth} from "./auth.js";
import type {Dispatcher} from "./dispatch.js";
import {OrderError} from "./orders.js";

export function registerRiders(app:FastifyInstance,auth:ReturnType<typeof registerAuth>,worker?:Dispatcher){
  const uuid={type:"string",format:"uuid"};
  const params={type:"object",required:["id"],properties:{id:uuid}};
  const common={tags:["Dispatch"],security:[{bearerAuth:[]}],params};
  function service(){
    if(!worker)throw new OrderError(503,"DISPATCH_UNAVAILABLE");
    return worker;
  }
  app.post<{Params:{id:string},Body:{lat:number,lng:number}}>("/api/riders/:id/location",{schema:{
    ...common,summary:"Update rider position every five seconds",body:{
      type:"object",required:["lat","lng"],additionalProperties:false,properties:{
        lat:{type:"number",minimum:-85.05112878,maximum:85.05112878},lng:{type:"number",minimum:-180,maximum:180}
      }},response:{200:{type:"object",properties:{ok:{type:"boolean"}}}}
  }},async(req,reply)=>{
    const start=performance.now();
    const actor=await auth(req,reply,["RIDER"],req.params.id,"ping");if(!actor)return reply;
    const authorized=performance.now();
    try{await service().locations.ping(actor.id,req.body.lat,req.body.lng);}
    catch{throw new OrderError(503,"LOCATION_UNAVAILABLE");}
    const written=performance.now();
    reply.header("Server-Timing",`auth;dur=${(authorized-start).toFixed(1)}, location;dur=${(written-authorized).toFixed(1)}`);
    return {ok:true};
  });
  app.get<{Params:{id:string}}>("/api/riders/:id/route",{schema:{
    ...common,summary:"Get your active pickups and ordered delivery stops",
    description:"Nearby deliveries from one restaurant may share a pickup. Completed stops disappear."
  }},async(req,reply)=>{
    const actor=await auth(req,reply,["RIDER"],req.params.id);if(!actor)return reply;
    return service().route(actor.id);
  });
  app.get<{Params:{id:string}}>("/api/riders/:id/offers",{schema:{
    ...common,summary:"List current offers for this rider",response:{200:{type:"object",properties:{
      offers:{type:"array",items:{type:"object",properties:{offer_id:uuid,order_id:uuid}}}
    }}}
  }},async(req,reply)=>{
    const actor=await auth(req,reply,["RIDER"],req.params.id,"offers");if(!actor)return reply;
    return service().offers(actor.id);
  });
  app.post<{Params:{id:string,offerId:string}}>("/api/riders/:id/offers/:offerId/accept",{schema:{
    ...common,summary:"Accept a pending offer within 30 seconds",
    params:{type:"object",required:["id","offerId"],properties:{id:uuid,offerId:uuid}},
    response:{200:{type:"object",properties:{order_id:uuid,rider_id:uuid,offer_id:uuid,status:{type:"string"}}}}
  }},async(req,reply)=>{
    const actor=await auth(req,reply,["RIDER"],req.params.id);if(!actor)return reply;
    return service().accept(actor.id,req.params.offerId);
  });
}
