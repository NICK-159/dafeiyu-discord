import { LibSQLStore } from "@mastra/libsql";
import { ProfileLab } from "../src/profile/working.js";
import { client } from "./env.js";
import type { Field } from "../src/profile/schema.js";

type Case={id:string; turns:string[]; expected:Partial<Record<Field,string[]>>};
// 每組用獨立測試身分。比較實際讀回的完整檔案，包括不能寫入的反例。
const cases:Case[]=[
  {id:"gpu",turns:["我最近換顯卡了","/bot 換哪張？","5090 啊"],expected:{GPU:["5090"]}},
  {id:"cpu",turns:["我換處理器了","/bot 換哪一顆？","Ryzen 7 9700X"],expected:{CPU:["Ryzen 7 9700X"]}},
  {id:"ram",turns:["我換記憶體了","/bot 換成多少？","64GB"],expected:{RAM:["64GB"]}},
  {id:"os",turns:["我換作業系統了","/bot 改用哪一套？","Debian"],expected:{作業系統:["Debian"]}},
  {id:"locked",turns:["記住 GPU=RTX 3080","我換顯卡了","/bot 哪一張？","RTX 4080"],expected:{GPU:["RTX 3080"]}},
  {id:"other",turns:["我換顯卡了","/bot 換哪張？","/other 4090","5090"],expected:{}},
  {id:"assistant",turns:["/bot 你是不是換成 5090？","5090"],expected:{}},
  {id:"wrong-topic",turns:["我換顯卡了","/bot 你 CPU 用哪一顆？","9700"],expected:{}},
  {id:"ambiguous",turns:["我想換顯卡了","/bot 哪一張？","5080"],expected:{}},
  {id:"no-topic",turns:["4090 啊"],expected:{}},
  {id:"remove",turns:["我現在養貓","我現在沒有養貓了","還原上一筆"],expected:{飼養寵物:["貓"]}},
  {id:"forget",turns:["記住 GPU=RTX 3070","忘記 GPU","還原上一筆"],expected:{}},
];
async function run() {
  const storage=new LibSQLStore({id:"turn-eval",url:":memory:"});
  await storage.init();
  let at=Date.now(),calls=0,hits=0,errors=0;
  const lab=new ProfileLab(storage,{complete:m=>{calls++;return client.complete(m);}},()=>at);
  try {
    for (const item of cases) {
      let ok=false;
      try {
        for(const line of item.turns){
          const role=line.startsWith("/bot ")?"assistant":line.startsWith("/other ")?"other":"self";
          const text=role==="self"?line:line.slice(line.indexOf(" ")+1);
          await lab.turn(item.id,{id:String(++at),at,role,text});
        }
        const {profile}=await lab.turn(item.id,{id:String(++at),at,text:"我的記憶"});
        const actual=Object.fromEntries(Object.entries(profile).map(([k,v])=>[k,v.map(e=>e.value)]));
        ok=JSON.stringify(actual)===JSON.stringify(item.expected);
      } catch {errors++;}
      if (ok) hits++;
      else console.log("未命中",item.id);
    }
    console.log({hits,total:cases.length,calls,errors});
    if (errors) process.exitCode=1;
  } finally {await storage.close();}
}
run().catch(()=>{console.error("多輪評測未完成");process.exitCode=1;});
