import { database } from "./storage.js";
import { migrate } from "./schema.js";

async function run() {
  const pool = database(process.env.DATABASE_URL ?? "");
  try {
    const client = await pool.connect();
    try {
      const files = await migrate((sql, params) => client.query(sql, params));
      console.log(files.length ? "Applied " + files.join(", ") : "Schema up to date");
    } finally { client.release(true); }
  } finally { await pool.end(); }
}
run().catch(error => {
  const code = String(error?.code ?? "");
  console.error("Migration failed. Check DATABASE_URL, network and schema.", /^[A-Z0-9_]{4,30}$/.test(code) ? code : "");
  process.exitCode = 1;
});
