import type { ChatCompleter } from "../../src/core/llm.js";
import { assess, applyEvidence, type Line } from "../src/profile/evidence.ts";
import type { Field, Profile } from "../src/profile/schema.ts";

// 評測只修改複本，與正式事件共用提案、複核及欄位更新規則。
export async function evaluateD(lines:Line[], client:ChatCompleter, ttlDays:number, initial=new Map<string,Profile>(),
    previous=new Map<string,Map<Field,number>>()) {
  const changes=structuredClone(previous);
  const profiles=structuredClone(initial);
  const decisions:("saved"|"removed"|"pending"|"ignored")[]=[];
  for (const {evidence:p,verdict} of await assess(lines,client,profiles)) {
    if (verdict!=="accepted") {
      decisions.push(verdict==="ignored"?"ignored":"pending");
      continue;
    }
    const profile=profiles.get(p.speaker)??{};
    const removed=changes.get(p.speaker)??new Map<Field,number>();
    decisions.push(applyEvidence(profile,p,ttlDays,removed,"event-"+p.at+"-"+p.line));
    changes.set(p.speaker,removed);
    profiles.set(p.speaker,profile);
  }
  return {profiles,decisions,changes};
}
