import {km} from "./tracking.js";

type Row=Record<string,unknown>;
const point=(o:Row)=>({lat:Number(o.delivery_lat),lng:Number(o.delivery_lng)});

// A single pickup followed by the nearer drop minimizes total direct distance for two stops.
export function planPair(rows:Row[]){
  if(rows.length!==2)return null;
  const a=rows[0]!,b=rows[1]!;
  if(a.restaurant_id!==b.restaurant_id||a.status!=="READY"||b.status!=="READY")return null;
  const pickup={lat:Number(a.latitude),lng:Number(a.longitude)};
  const between=km(point(a),point(b));
  const d1=km(pickup,point(a)),d2=km(pickup,point(b));
  const extra=Math.min(d1,d2)+between-Math.max(d1,d2);
  if(!(between<=0.75 && extra<=0.5))return null;
  const [first,second]=d1<d2||d1===d2&&String(a.id)<String(b.id)?[a,b]:[b,a];
  return {first:first.id,second:second.id,extra_meters:Math.max(0,Math.round(extra*1000))};
}
export function dispatchPolicy(backlog:number,points:{meters:number}[]){
  const local=points.filter(p=>p.meters<=5000).length;
  const surge=backlog>=3 && backlog>local;
  return {surge,radius:surge?8000:5000};
}
