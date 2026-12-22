import {expect,it} from "vitest";
import {overlaps,percentile} from "../scripts/simulation.mjs";

it("allows back-to-back reservations at the same timestamp",()=>{
  expect(overlaps([[5,8],[1,5],[8,10]],1)).toBe(false);
});
it("detects a brief third slot before all three orders have finished",()=>{
  expect(overlaps([[1,10],[2,12],[9,15]],2)).toBe(true);
});
it("allows double occupancy at capacity two and ignores empty intervals",()=>{
  expect(overlaps([[1,10],[2,12],[8,8],[10,14]],2)).toBe(false);
});
it("uses nearest rank for reported latency and distinguishes missing samples",()=>{
  expect(percentile([],0.95)).toBeNull();
  expect(percentile([300,90,210],0.5)).toBe(210);
  expect(percentile(Array.from({length:100},(_,i)=>100-i),0.95)).toBe(95);
});
