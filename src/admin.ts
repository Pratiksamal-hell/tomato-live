import {randomUUID} from "node:crypto";
import {SignJWT} from "jose";
import type {Database} from "./auth.js";

// Operator-only helper. Never expose token issuance as a public HTTP route.
export async function withAdmin<T>(db:Database,secret:string,use:(token:string)=>Promise<T>){
  const key=new TextEncoder().encode(secret.trim());
  if(key.length<32)throw Error("Admin configuration incomplete");
  const id=randomUUID();
  const token=await new SignJWT({role:"ADMIN",evaluation:true})
    .setProtectedHeader({alg:"HS256",typ:"JWT"}).setIssuer("tomato-live")
    .setAudience("tomato-live-api").setSubject(id).setIssuedAt().setExpirationTime("5m").sign(key);
  await db.query(`INSERT INTO users(id,role,name,email,is_evaluation)
    VALUES ($1,'ADMIN','Temporary review',$2,true)`,[id,id+"@actors.invalid"]);
  try{return await use(token);}
  finally{
    await db.query("DELETE FROM users WHERE id=$1 AND role='ADMIN' AND is_evaluation",[id]);
  }
}
