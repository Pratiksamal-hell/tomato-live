export type Candidate={id:string,meters:number,seen:number};
export type Fix={lat:number,lng:number,seen:number};
export interface Locations {
  positions?(ids:string[]):Promise<Map<string,Fix>>;
  ping(id:string,lat:number,lng:number):Promise<void>;
  nearby(lat:number,lng:number,radius?:number):Promise<Candidate[]>;
}

// Keep both indexes in the same cluster slot. The server supplies the timestamp.
const write=`
local now=tonumber(ARGV[1])
local last=redis.call('ZSCORE',KEYS[2],ARGV[2])
if last and tonumber(last)>now then return 0 end
redis.call('GEOADD',KEYS[1],ARGV[3],ARGV[4],ARGV[2])
redis.call('ZADD',KEYS[2],now,ARGV[2])
local stale=redis.call('ZRANGEBYSCORE',KEYS[2],'-inf',now-60000,'LIMIT',0,32)
for _,id in ipairs(stale) do
 redis.call('ZREM',KEYS[1],id)
 redis.call('ZREM',KEYS[2],id)
end
redis.call('EXPIRE',KEYS[1],180)
redis.call('EXPIRE',KEYS[2],180)
return 1`;
const search=`
local result={}
local matches=redis.pcall('GEOSEARCH',KEYS[1],'FROMLONLAT',ARGV[1],ARGV[2],'BYRADIUS',ARGV[4],'m','ASC','WITHDIST')
if matches.err then
 matches=redis.call('GEORADIUS',KEYS[1],ARGV[1],ARGV[2],ARGV[4],'m','WITHDIST','ASC')
end
for _,row in ipairs(matches) do
 local seen=redis.call('ZSCORE',KEYS[2],row[1])
 if seen and tonumber(seen)>tonumber(ARGV[3])-60000 then
  table.insert(result,row[1])
  table.insert(result,tostring(row[2]))
  table.insert(result,seen)
 end
end
return result`;

export class RedisLocations implements Locations {
  constructor(private run:(args:(string|number)[])=>Promise<unknown>){}
  private eval(script:string,...args:(string|number)[]){
    return this.run(["EVAL",script,2,"tomato:{riders}:geo","tomato:{riders}:seen",...args]);
  }
  async ping(id:string,lat:number,lng:number){
    const ok=await this.eval(write,Date.now(),id,lng,lat);
    if(ok!==1 && ok!==0)throw Error("Location write failed");
  }
  async positions(ids:string[]){
    const fixes=new Map<string,Fix>();
    if(!ids.length)return fixes;
    const rows=await this.eval(`
      local out={}
      for _,id in ipairs(ARGV) do
        local seen=redis.call('ZSCORE',KEYS[2],id)
        if seen then
          local p=redis.call('GEOPOS',KEYS[1],id)[1]
          if p then
            table.insert(out,id)
            table.insert(out,p[1])
            table.insert(out,p[2])
            table.insert(out,seen)
          end
        end
      end
      return out`,...ids);
    if(!Array.isArray(rows)||rows.length%4)throw Error("GEO_RESPONSE");
    for(let i=0;i<rows.length;i+=4){
      const lng=Number(rows[i+1]),lat=Number(rows[i+2]),seen=Number(rows[i+3]);
      if([lng,lat,seen].every(Number.isFinite))fixes.set(rows[i],{lat,lng,seen});
    }
    return fixes;
  }
  async nearby(lat:number,lng:number,radius=5000){
    const rows=await this.eval(search,lng,lat,Date.now(),radius);
    if(!Array.isArray(rows) || rows.length%3)throw Error("GEO_RESPONSE");
    const points:Candidate[]=[];
    for(let i=0;i<rows.length;i+=3){
      const id=rows[i],meters=Math.round(Number(rows[i+1])),seen=Number(rows[i+2]);
      if(typeof id!=="string" || !Number.isFinite(meters) || !Number.isFinite(seen))throw Error("GEO_RESPONSE");
      points.push({id,meters,seen});
    }
    return points;
  }
}
