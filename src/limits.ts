// Per-process fixed windows for a single-instance deployment.
// Actor IDs and registered routes are supplied only after authentication.
export class ActorLimits {
  private windows=new Map<string,{until:number,count:number}>();
  take(id:string,route:string,now=Date.now()){
    const limit=route==="/api/support/ask"?20:route.endsWith("/location")?60:600;
    const key=id+"|"+route;
    let window=this.windows.get(key);
    if(!window||window.until<=now){
      if(this.windows.size>=20000){
        for(const [k,w] of this.windows)if(w.until<=now)this.windows.delete(k);
        if(this.windows.size>=20000&&!window)return {limit,remaining:0,retry:60};
      }
      window={until:now+60000,count:0};
      this.windows.set(key,window);
    }
    const retry=window.count>=limit?Math.ceil((window.until-now)/1000):0;
    if(!retry)window.count++;
    return {limit,retry,remaining:limit-window.count};
  }
}
