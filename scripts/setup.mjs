import {readFileSync,writeFileSync} from "node:fs";
import {randomBytes} from "node:crypto";
import {parseEnv} from "node:util";
import {execFileSync} from "node:child_process";
import {createInterface} from "node:readline/promises";

execFileSync("git",["check-ignore","-q",".env"]);
const file=readFileSync(".env","utf8");
const env=parseEnv(file);
if(!env.DATABASE_URL) throw Error("Configure DATABASE_URL first.");
if(env.JWT_SECRET && env.JWT_SECRET.trim().length<32) throw Error("Existing secret is too short. Supply a strong key first.");
const cli=createInterface({input:process.stdin,output:process.stdout});
const choice=await cli.question("Enable demo actor creation locally and set missing JWT and payment secrets? [y/N] ");
cli.close();
if(choice.trim().toLowerCase()!=="y")process.exit(0);
let next=file;
for(const [key,value] of Object.entries({JWT_SECRET:env.JWT_SECRET||randomBytes(32).toString("hex"),PAYMENT_WEBHOOK_SECRET:env.PAYMENT_WEBHOOK_SECRET||randomBytes(32).toString("hex"),EVAL_ENABLED:"true"})){
  if(key!=="EVAL_ENABLED"&&env[key])continue;
  const re=new RegExp("^ *(?:export +)?"+key+" *=[^\\r\\n]*","gm");
  const matches=next.match(re);
  if(matches?.length>1)throw Error("Remove duplicate "+key+" entries first.");
  next=matches?next.replace(re,key+"="+value):next+"\n"+key+"="+value+"\n";
}
const updated=parseEnv(next);
for(const k of Object.keys(env))if(!["JWT_SECRET","PAYMENT_WEBHOOK_SECRET","EVAL_ENABLED"].includes(k)&&env[k]!==updated[k])throw Error("Unexpected change. Edit .env manually.");
writeFileSync(".env",next,{mode:0o600});
console.log("Local evaluation enabled. Keep .env private. Restart your local server.");
