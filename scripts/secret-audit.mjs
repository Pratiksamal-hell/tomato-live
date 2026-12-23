// Local, read-only known-value check. Never print values or send them to a network.
// Git receives exact patterns on stdin, not in command-line arguments or a temporary secret file.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const required=["DATABASE_URL","UPSTASH_REDIS_REST_TOKEN","JWT_SECRET","PAYMENT_WEBHOOK_SECRET"];
const optional=["RENDER_PAYMENT_WEBHOOK_SECRET","GEMINI_API_KEY"];
export function knownValues(env){
  const searched=[],missing=[],skipped=[],patterns=new Set();
  function add(label,value){
    if(typeof value!=="string"||value.length<4||/[\r\n\x00]/.test(value)){
      skipped.push(label);
      return;
    }
    searched.push(label);
    patterns.add(value);
  }
  for(const name of [...required,...optional]){
    if(!env[name]){missing.push(name);continue;}
    add(name,env[name]);
  }
  if(env.DATABASE_URL){
    try{
      const password=new URL(env.DATABASE_URL).password;
      if(password){
        add("DATABASE_URL password (encoded)",password);
        const decoded=decodeURIComponent(password);
        if(decoded!==password)add("DATABASE_URL password (decoded)",decoded);
      }else skipped.push("DATABASE_URL password (not present)");
    }catch{skipped.push("DATABASE_URL password (could not parse)");}
  }
  return {values:[...patterns].sort((a,b)=>b.length-a.length),searched,missing,skipped};
}

export function auditHistory(cwd,env){
  const {values,searched,missing,skipped}=knownValues(env);
  if(!values.length)throw Error("No usable credential values were loaded.");
  const run=(args,input)=>spawnSync("git",args,{cwd,input,encoding:"utf8",maxBuffer:16*1024*1024,windowsHide:true});
  const history=run(["rev-parse","--is-shallow-repository"]);
  if(history.error||history.status!==0||!["true","false"].includes(history.stdout.trim()))throw Error("Could not determine history scope.");
  const shallow=history.stdout.trim()==="true";
  const refs=run(["rev-list","--all","HEAD"]);
  if(refs.error||refs.status!==0)throw Error("Could not enumerate Git commits.");
  const commits=[...new Set(refs.stdout.trim().split(/\s+/).filter(Boolean))];
  if(!commits.length||commits.some(c=>! /^[a-f0-9]{40,64}$/.test(c)))throw Error("No valid commit list.");
  const redact=line=>values.reduce((text,value)=>text.split(value).join("[redacted]"),line);
  const matches=[];
  for(const commit of commits){
    const result=run(["grep","--text","--files-with-matches","--fixed-strings","-z","-f","-",commit,"--"],values.join("\n")+"\n");
    if(result.error||(![0,1].includes(result.status)))throw Error("Git content scan did not complete.");
    if(result.status===0)matches.push(...result.stdout.split("\x00").filter(Boolean).map(redact));
  }
  const complete=required.every(name=>searched.includes(name)) && !skipped.length && !shallow;
  return {commits:commits.length, matches, searched, missing, skipped,shallow,complete};
}

function main(){
  try{
    const result=auditHistory(process.cwd(),process.env);
    console.log("Reachable commits checked:",result.commits);
    console.log("Credential sources checked (names only):",result.searched.join(", "));
    console.log("Not configured:",result.missing.join(", ")||"none");
    console.log("Skipped:",result.skipped.join(", ")||"none");
    console.log("Shallow Git history:",result.shallow?"yes (incomplete)":"no");
    if(result.matches.length){
      console.log("MATCH: inspect these commit/file references privately, rotate exposed credentials.");
      for(const match of result.matches.slice(0,50))console.log(JSON.stringify(match));
      if(result.matches.length>50)console.log("Additional matching references:",result.matches.length-50);
      process.exitCode=1;
    }else{
      console.log("NO MATCHES for the loaded credential values in reachable commit blobs.");
      if(!result.complete){
        console.log("INCOMPLETE: one or more required values or password variants were unavailable, or the repository is shallow.");
        process.exitCode=2;
      }
    }
    console.log("Limits: does not check unknown/rotated values, unreachable commits, remote-only refs, OCR of screenshots or encoded/altered forms not supplied. Check the deployment values separately if they differ.");
  }catch(e){
    // Never print Git stderr, stack traces or any input values.
    console.error("Secret-history check failed or was incomplete. Check .env, Git and the local repository configuration.");
    process.exitCode=2;
  }
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)main();
