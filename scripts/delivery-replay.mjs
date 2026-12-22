// Local synthetic scenario. No SQL, Redis client or internal service imports.
import {createHmac,randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';

const secret=process.env.PAYMENT_WEBHOOK_SECRET;
if(!secret)throw Error('Missing local PAYMENT_WEBHOOK_SECRET');
const base='http://127.0.0.1:3000/api';
const begun=performance.now();
const events=[];
const record=(source,title,detail)=>{
  const t=Math.round(performance.now()-begun);
  events.push({t,source,title,detail});
  console.log((t/1000).toFixed(2)+'s',title,detail);
};
async function request(path,actor,body,code=200,extra={}){
  const headers={...extra};
  if(actor)headers.Authorization='Bearer '+actor.token;
  if(body!==undefined)headers['content-type']='application/json';
  const response=await fetch(base+path,{method:body===undefined?'GET':'POST',headers,
    body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(12000)});
  if(response.status!==code)throw Error('Expected '+code+', received '+response.status);
  return response.json();
}
const near={lat:12+Math.random()*12,lng:73+Math.random()*12};
const {riders:[a,b],customers:[owner,other],restaurants:[shop]}=await request('/eval/actors',null,
  {near,riders:2,rider_capacity:1,customers:2,restaurants:1});
const route=r=>'/riders/'+r.id;
let offset=.005;
const ping=()=>Promise.all([a,b].map(r=>request(route(r)+'/location',r,{...near,lat:near.lat+(r===a?0:offset)})));
const body={restaurant_id:shop.id,total:450,delivery_location:{...near,lat:near.lat+.03}};
const headers={'Idempotency-Key':randomUUID()};
const {id}=await request('/orders',owner,body,201,headers);
const order='/orders/'+id;
const change=(status,actor)=>request(order+'/status',actor,{status});
const control=new AbortController();
let timer,deadline,pingFailed=false,delivered=false;
async function offer(r,limit){
  const start=performance.now();
  do{
    if(pingFailed)throw Error('GPS update failed');
    const {offers}=await request(route(r)+'/offers',r);
    const item=offers.find(x=>x.order_id===id);
    if(item)return route(r)+'/offers/'+item.offer_id+'/accept';
    await wait(450);
  }while(performance.now()-start<limit);
  throw Error('Offer observation timed out. Use isolated test storage.');
}
try{
  const retry=await request('/orders',owner,body,201,headers);
  assert.equal(retry.id,id);
  record('Order','One order after a retry','Both responses returned the same order ID.');
  const event={id:randomUUID(),type:'payment.succeeded',data:{order_id:id,amount:450}};
  const t=Math.floor(Date.now()/1000);
  const sig=createHmac('sha256',secret).update(t+'.'+JSON.stringify(event)).digest('hex');
  const signed={'X-Signature':'t='+t+',v1='+sig};
  await request('/payments/webhook',null,event,200,signed);
  const replay=await request('/payments/webhook',null,event,409,signed);
  assert.equal(replay.error.code,'EVENT_REPLAY');
  record('Payment','Duplicate payment event rejected','The first event succeeded. The same event returned HTTP 409.');
  await change('ACCEPTED',shop);
  await request(order+'/track',other,undefined,403);
  deadline=setTimeout(()=>control.abort(),105000);
  const stream=await fetch(base+order+'/track',{headers:{Authorization:'Bearer '+owner.token,Accept:'text/event-stream'},
    signal:control.signal,redirect:'error'});
  assert.equal(stream.status,200);
  assert.match(stream.headers.get('content-type'),/^text\/event-stream/);
  const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer='';
  async function next(test){
    while(true){
      const end=buffer.indexOf('\n\n');
      if(end<0){
        const part=await reader.read();
        if(part.done)throw Error('Tracking ended before the expected snapshot');
        buffer+=part.value;continue;
      }
      const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);
      if(!frame.startsWith('data: '))continue;
      const data=JSON.parse(frame.slice(6));
      assert.equal(data.order_id,id);
      if(test(data))return data;
    }
  }
  const accepted=await next(d=>d.status==='ACCEPTED');
  record('Tracking','Owner connected','A different customer received HTTP 403.');
  async function compare(snapshot,question,reason){
    const reply=await request('/support/ask',owner,{order_id:id,question});
    assert.equal(reply.order_id,id);
    assert.equal(reply.status,snapshot.status);
    if(reason)assert.equal(reply.delay_reason,reason);
    if(snapshot.status==='PICKED_UP')assert.equal(reply.eta_minutes,snapshot.eta_minutes);
    assert.ok(reply.tools_called.includes('get_order'));
    record('Support',snapshot.status+' · '+question,reply.answer);
  }
  await compare(accepted,'Why is it late?','AWAITING_READY');
  await ping();
  timer=setInterval(()=>ping().catch(()=>{pingFailed=true;}),5000);
  await change('READY',shop);
  const ready=await next(d=>d.status==='READY'&&!d.rider_id);
  const first=await offer(a,15000);
  const observed=performance.now();
  record('Dispatch','Rider A has the first offer','The nearer rider deliberately leaves the offer unanswered.');
  await compare(ready,'Why is it late?','OFFER_PENDING');
  const second=await offer(b,48000);
  const gap=((performance.now()-observed)/1000).toFixed(2);
  record('Dispatch','Rider B receives the replacement','Server acceptance window is 30 seconds. Client polls observed the offers '+gap+' s apart.');
  const expired=await request(first,a,{},409);
  assert.equal(expired.error.code,'OFFER_UNAVAILABLE');
  record('Dispatch','Late acceptance denied','Rider A received HTTP 409 before rider B accepted.');
  const outcomes=await Promise.all([0,1].map(async()=>{
    const res=await fetch(base+second,{method:'POST',headers:{Authorization:'Bearer '+b.token},redirect:'error',signal:AbortSignal.timeout(12000)});
    await res.text();return res.status;
  }));
  assert.deepEqual(outcomes.sort(),[200,409]);
  assert.equal((await request(order,owner)).rider_id,b.id);
  record('Dispatch','Two simultaneous accepts, one success','HTTP 200 and 409. The order shows rider B.');
  await next(d=>d.rider_id===b.id&&d.rider_location);
  await change('PICKED_UP',b);
  const before=await next(d=>d.status==='PICKED_UP'&&d.eta_seconds>0);
  offset=.024;
  await ping();
  const after=await next(d=>d.status==='PICKED_UP'&&d.eta_seconds>0&&d.eta_seconds<before.eta_seconds);
  record('Tracking','ETA falls as rider B moves',before.eta_seconds+' s to '+after.eta_seconds+' s.');
  assert.equal(after.eta_minutes,Math.max(1,Math.round(after.eta_seconds/60)));
  await compare(after,'Where is my order?');
  await change('DELIVERED',b);delivered=true;
  const final=await next(d=>d.status==='DELIVERED');
  assert.equal(final.rider_location,null);
  assert.equal(final.rider_id,null);
  assert.equal(final.eta_seconds,0);
  assert.ok((await reader.read()).done);
  record('Tracking','Delivery closes the stream','Final ETA was zero. Rider identity and location were absent.');
  await compare(final,'Where is my order?');
  assert.equal(pingFailed,false);
  const report={run:'Local HTTP and SSE • synthetic order',events};
  const name='delivery-'+Date.now()+'.json';
  await writeFile(name,JSON.stringify(report,null,2),{flag:'wx'});
  console.log('PASS',name);
}finally{
  clearInterval(timer);clearTimeout(deadline);control.abort();
  if(!delivered){
    try{
      const current=await request(order,owner);
      if(current.status==='PICKED_UP'&&current.rider_id===b.id)await change('DELIVERED',b);
      else if(['PLACED','ACCEPTED','READY'].includes(current.status))
        await request(order+'/status',shop,{status:'CANCELLED',reason:'Synthetic replay ended'});
    }catch{console.warn('Review unfinished synthetic order',id);}
  }
}
