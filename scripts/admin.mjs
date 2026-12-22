import {database} from "../dist/storage.js";
import {withAdmin} from "../dist/admin.js";

let db;
try{
  if(process.env.EVAL_ENABLED!=="true")throw Error();
  db=database(process.env.DATABASE_URL??"");
  await withAdmin(db,process.env.JWT_SECRET??"",async token=>{
    const read=async path=>{
      const res=await fetch("http://127.0.0.1:3000/api"+path,{
        redirect:"error",headers:{authorization:"Bearer "+token},signal:AbortSignal.timeout(15000)
      });
      if(!res.ok)throw Error();
      return res.json();
    };
    if((await read("/auth/me")).role!=="ADMIN")throw Error();
    const summary=await read("/admin/dispatch");
    console.log("Dispatch job counts",summary);
  });
  console.log("PASS: temporary admin authenticated, read queue counts and removed.");
}catch{
  console.error("Admin check failed. Check the local server, build, evaluation mode and database. Verify temporary account cleanup.");
  process.exitCode=1;
}finally{await db?.end();}
