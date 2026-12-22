import {database} from "../dist/storage.js";
import {simulate} from "./simulation.mjs";
let db;
try{
  db=database(process.env.DATABASE_URL??"");
  const health=await fetch("http://127.0.0.1:3000/ready",{signal:AbortSignal.timeout(15000),redirect:"error"});
  if(!health.ok || (await health.json()).status!=="ready")throw Error("Local services are not ready");
  await simulate(db,process.argv[2],process.env.PAYMENT_WEBHOOK_SECRET);
}catch(e){
  const safe=/^(HTTP [0-9]{3} [A-Z_]+|Simulation failed\. Inspect counts and timings above\.|Initial GPS round failed\. Check the server and Redis\.|Local services are not ready)$/;
  console.error(safe.test(e.message)?e.message:"Check npm start, localhost port 3000, .env and database connectivity.");
  process.exitCode=1;
}finally{await db?.end();}
