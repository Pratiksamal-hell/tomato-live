import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { auditHistory, knownValues } from "../scripts/secret-audit.mjs";

// Real Git subprocesses can be slower on Windows under parallel test load.
const GIT_TEST_TIMEOUT_MS = 20_000;
const mock="example-"+ "synthetic-"+ "value-73921";
const encoded="demo%40password-73921";
const env={
  DATABASE_URL:["postgres:", "//demo:",encoded,"@example.invalid/db"].join(""),
  UPSTASH_REDIS_REST_TOKEN:mock,
  JWT_SECRET:"synthetic-demo-jwt-"+"test-only-987654321",
  PAYMENT_WEBHOOK_SECRET:"synthetic-payment-"+"fixture-123"
};
const git=(cwd,args)=>execFileSync("git",args,{cwd,stdio:"pipe",encoding:"utf8"});
function repo(fn){
  const cwd=mkdtempSync(join(tmpdir(),"tomato-audit-"));
  try{
    git(cwd,["init","-q"]);
    git(cwd,["config","user.name","Synthetic Test"]);
    git(cwd,["config","user.email","test@example.invalid"]);
    return fn(cwd);
  }finally{rmSync(cwd,{recursive:true,force:true});}
}
function commit(cwd,body){
  writeFileSync(join(cwd,"README.md"),body);
  git(cwd,["add","README.md"]);
  git(cwd,["commit","-qm","synthetic audit fixture"]);
}
it("collects exact known values and encoded/decoded database password without requiring optional credentials",()=>{
  const k=knownValues(env);
  expect(k.values).toContain(encoded);
  expect(k.values).toContain(decodeURIComponent(encoded));
  expect(k.values).toContain(mock);
  expect(k.missing).toContain("GEMINI_API_KEY");
  expect(knownValues({JWT_SECRET:"a\nb"}).skipped).toContain("JWT_SECRET");
});

it("finds a credential that was removed from HEAD without returning credential text",()=>repo(cwd=>{
  commit(cwd,"first commit contains "+mock+"\n");
  commit(cwd,"safe current version\n");
  const result=auditHistory(cwd,env);
  expect(result.commits).toBe(2);
  expect(result.matches).toHaveLength(1);
  expect(result.matches[0]).toMatch(/README\.md/);
  expect(JSON.stringify(result)).not.toContain(mock);
  expect(result.complete).toBe(true);
}), GIT_TEST_TIMEOUT_MS);

it("reports no matches for known values and distinguishes incomplete coverage",()=>repo(cwd=>{
  commit(cwd,"nothing sensitive\n");
  expect(auditHistory(cwd,env)).toMatchObject({commits:1,matches:[],complete:true});
  expect(auditHistory(cwd,{JWT_SECRET:env.JWT_SECRET})).toMatchObject({matches:[],complete:false});
}), GIT_TEST_TIMEOUT_MS);
