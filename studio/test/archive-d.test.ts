import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChatCompleter } from "../../src/core/llm.js";
import { evaluateD } from "../eval/archive-d.ts";
import { apply, type Profile } from "../src/profile/schema.ts";

function line(text:string,speaker="A",at=1000) { return {text,speaker,at}; }
function model(candidates:unknown[],accept=[0],pending:number[]=[]):ChatCompleter {
  return {async complete(messages) {
    const request=JSON.parse(String(messages[1]!.content));
    return JSON.stringify(Array.isArray(request)?candidates:{accept,pending});
  }};
}
const preference={line:0,field:"偏好語言",value:"日文"};
const app={line:0,field:"常用軟體",value:"Vim"};
const initial=(manual=false)=>{
  const p:Profile={};
  const op=manual?"manual":"statement";
  apply(p,{op,field:"偏好語言",value:"中文"},"m1",10);
  apply(p,{op,field:"常用軟體",value:"Vim"},"m2",20);
  apply(p,{op,field:"常用軟體",value:"Emacs"},"m3",20);
  apply(p,{op,field:"目前遊玩",value:"風之谷"},"m4",20);
  return new Map([["A",p]]);
};

test("倒裝自述與跨插話證據限定同一人，資料期限從說話當時起算",async()=>{
  const chat=[line("講到這個，我平常用的編輯器"),line("Atom","B"),line("Vim","A",2000)];
  const r=await evaluateD(chat,model([{...app,line:2,context:[0]}, {...app,line:1,value:"Atom",context:[0]}]),0);
  assert.equal(r.profiles.get("A")?.常用軟體?.[0]?.value,"Vim");
  assert.equal(r.profiles.get("A")?.常用軟體?.[0]?.expiresAt,2000+365*86400000);
  assert.equal(r.profiles.has("B"),false);
  const capped=await evaluateD([line("我常用 Vim")],model([]),3);
  assert.equal(capped.profiles.get("A")?.常用軟體?.[0]?.expiresAt,1000+3*86400000);
});

test("不能把他人、問題、未出現的值或暫緩項寫入",async()=>{
  for(const text of ["我同事的回覆語言是日文","我用日文回答好嗎？","你偏好日文","我偏好英文"]) {
    const r=await evaluateD([line(text)],model([preference]),0);
    assert.equal(r.profiles.size,0);
  }
  const wait=await evaluateD([line("我偏好用日文回覆")],model([preference],[],[0]),0);
  assert.deepEqual(wait.decisions,["pending"]);
  assert.equal(wait.profiles.size,0);
  await assert.rejects(evaluateD([line("我偏好用日文回覆")],model([preference],[0],[0]),0));
  await assert.rejects(evaluateD([line("我偏好用日文回覆")],model([preference],[1]),0));
});

test("多語偏好不覆寫手動值或較新資料，停用僅移除指定軟體，停玩移至歷史",async()=>{
  const before=initial();
  const updated=await evaluateD([line("我偏好用日文回覆")],model([preference]),0,before);
  assert.deepEqual(updated.profiles.get("A")?.偏好語言?.map(e=>e.value),["中文","日文"]);
  assert.equal(before.get("A")?.偏好語言?.[0]?.value,"中文");
  const old=await evaluateD([line("我偏好用日文回覆","A",5)],model([preference]),0,before);
  assert.deepEqual(old.profiles,before);
  const manual=await evaluateD([line("我偏好用日文回覆")],model([preference]),0,initial(true));
  assert.deepEqual(manual.profiles,initial(true));
  const stopped=await evaluateD([line("我不再用Vim了"),line("我不玩風之谷了","A",2000)],
    model([app],[0,1]),0,before);
  const person=stopped.profiles.get("A")!;
  assert.deepEqual(person.常用軟體?.map(v=>v.value),["Emacs"]);
  assert.equal(person.目前遊玩,undefined);
  assert.equal(person.曾經遊玩?.[0]?.value,"風之谷");
  const protectedStop=await evaluateD([line("我不再用Vim了")],model([app]),0,initial(true));
  assert.deepEqual(protectedStop.profiles,initial(true));
});

test("一次使用與單句衝突不可直接記成習慣或語言偏好",async()=>{
  const r=await evaluateD([line("我剛開Vim看檔案")],model([app]),0);
  assert.equal(r.profiles.size,0);
  const conflict=await evaluateD([line("我喜歡用日文或英文回覆")],model([preference,{...preference,value:"英文"}],[0,1]),0);
  assert.deepEqual(conflict.decisions,["pending","pending"]);
  assert.equal(conflict.profiles.size,0);
});

test("觸及敏感資料時中止呼叫模型",async()=>{
  let calls=0;
  await assert.rejects(evaluateD([line("我的密碼")],{async complete(){ calls++;return "[]"; }},0));
  assert.equal(calls,0);
});

test("只接受單一 JSON 區塊，格式錯誤最多再試一次",async()=>{
  let calls=0;
  const responses=[
    "無法判斷",
    "\x60\x60\x60json\n"+JSON.stringify([preference])+"\n\x60\x60\x60\n補充說明",
    '{"accept":[0],"pending":[]}',
  ];
  const r=await evaluateD([line("我一般想用日文回答")],{async complete(){return responses[calls++]!;}},0);
  assert.equal(calls,3);
  assert.equal(r.profiles.get("A")?.偏好語言?.[0]?.value,"日文");
  calls=0;
  await assert.rejects(evaluateD([line("我偏好日文")],{async complete(){
    calls++;
    return "\x60\x60\x60json\n[]\n\x60\x60\x60\n\x60\x60\x60json\n[]\n\x60\x60\x60";
  }},0));
  assert.equal(calls,2);
});

test("提及本人不等於本人持有，跨越過長停頓的片語不合併",async()=>{
  const mention=await evaluateD([line("日文回覆別跟我說不夠")],model([preference]),0);
  assert.equal(mention.profiles.size,0);
  const pause=await evaluateD([line("我的回覆語言"),line("日文","A",121001)],
    model([{...preference,line:1,context:[0]}]),0);
  assert.equal(pause.profiles.size,0);
});

test("飲食限制必須保留本人否定，不得拆成正面喜好",async()=>{
  const food={line:0,field:"飲食偏好",value:"牛奶"};
  const r=await evaluateD([line("我不喝牛奶")],model([food]),0);
  assert.deepEqual(r.profiles.get("A")?.飲食偏好?.map(e=>e.value),["不喝牛奶"]);
  const split=await evaluateD([line("牛奶和豆漿我都不能喝")],model([food,{...food,value:"豆漿"}]),0);
  assert.deepEqual(split.profiles.get("A")?.飲食偏好?.map(e=>e.value),["牛奶和豆漿我都不能喝"]);
  const rejected=await evaluateD([line("牛奶和豆漿我都不能喝")],model([food],[]),0);
  assert.equal(rejected.profiles.size,0);
  const meal=await evaluateD([line("我今天不喝牛奶")],model([food]),0);
  assert.equal(meal.profiles.size,0);
});

test("沒有本人支持的其他人飲食限制不能補進個人檔案",async()=>{
  const r=await evaluateD([line("我常去早餐店"),line("不喝牛奶","B")],
    model([{line:1,context:[0],field:"飲食偏好",value:"不喝牛奶"}]),0);
  assert.equal(r.profiles.size,0);
});

test("容許無作用的附註，模型給錯成員代號必須排除且不能放寬操作欄位",async()=>{
  const pet={line:0,field:"飼養寵物",value:"兔子"};
  const chat=[line("我家有養兔子")];
  const valid=await evaluateD(chat,model([{...pet,speaker:"A",note:"只供顯示"}]),0);
  assert.equal(valid.profiles.get("A")?.飼養寵物?.[0]?.value,"兔子");
  const wrong=await evaluateD(chat,model([{...pet,speaker:"B",備註:"代答"}]),0);
  assert.equal(wrong.profiles.size,0);
  await assert.rejects(evaluateD(chat,model([{...pet,op:"DELETE"}]),0));
});

test("倒裝停用只操作原有的指定值，轉述和相似名稱不能觸發",async()=>{
  const offline={async complete():Promise<string>{ throw new Error("已核對現有值，不應重問模型"); }};
  const first=await evaluateD([line("Vim 我現在不用了")],offline,0,initial());
  assert.deepEqual(first.profiles.get("A")?.常用軟體?.map(e=>e.value),["Emacs"]);
  const game=await evaluateD([line("風之谷，我退坑了")],offline,0,initial());
  assert.equal(game.profiles.get("A")?.曾經遊玩?.[0]?.value,"風之谷");
  for (const t of ["他說 Vim 我不用了","VimPro 我不用了","我朋友說我不用Vim了"]) {
    const r=await evaluateD([line(t)],model([app]),0,initial());
    assert.deepEqual(r.profiles,initial());
  }
});

test("沒有可用線索的聊天不推論，不能從別人的內容借用話題",async()=>{
  const unused={async complete():Promise<string>{throw new Error("不應送出請求");}};
  for (const chat of [
    [line("我來了"),line("哈囉","B")],
    [line("明天幾點出門"),line("我再看看","B")],
    [line("我回來了"),line("你的筆電有幾 GB？","B")],
    [line("我哥最近在玩遊戲"),line("我聽到了","B")],
  ]) {
    const result=await evaluateD(chat,unused,0);
    assert.equal(result.profiles.size,0);
  }
});

test("精確的單句自述僅請求一次複核，拒絕或暫緩不得寫入",async()=>{
  for (const text of ["我不喝咖啡","我常用 Blender"]) {
    for (const status of ["accept","pending","ignore"]) {
      let calls=0;
      const result=await evaluateD([line(text)],{async complete(messages) {
        calls++;
        const request=JSON.parse(String(messages[1]!.content));
        assert.equal(request.candidates.length,1);
        assert.equal(request.candidates[0].speaker,"A");
        return JSON.stringify({accept:status==="accept"?[0]:[],pending:status==="pending"?[0]:[]});
      }},0);
      assert.equal(calls,1);
      assert.equal(result.profiles.size,status==="accept"?1:0);
    }
  }
});

test("多句說明保留本人前後文，只提議有證據的欄位",async()=>{
  const chat=[line("我常用的繪圖軟體"),line("我是用另一個","B"),line("Krita")];
  const result=await evaluateD(chat,{async complete(messages){
    const request=JSON.parse(String(messages[1]!.content));
    if (Array.isArray(request)) {
      assert.equal(request.length,3);
      return JSON.stringify([{line:2,field:"常用軟體",value:"Krita",context:[0]},
        {line:2,field:"稱呼",value:"Krita",context:[0]}]);
    }
    assert.equal(request.candidates.length,1);
    return JSON.stringify({accept:[0],pending:[]});
  }},0);
  assert.equal(result.profiles.get("A")?.常用軟體?.[0]?.value,"Krita");
});

test("多人同時提供同一種資料時，整段共用一次複核並保留各自的值",async()=>{
  let calls=0;
  const r=await evaluateD([line("我常用 Affinity Photo"),line("我常用 Audacity","B")],{
    async complete(messages){
      const input=JSON.parse(String(messages[1]!.content));
      assert.deepEqual(input.candidates.map((c:{speaker:string})=>c.speaker),["A","B"]);
      calls++;
      return JSON.stringify({accept:[1],pending:[0]});
    }
  },0);
  assert.equal(calls,1);
  assert.equal(r.profiles.has("A"),false);
  assert.equal(r.profiles.get("B")?.常用軟體?.[0]?.value,"Audacity");
});

test("同一人的兩則話分別報軟體和歸屬時，不能省去多句判斷",async()=>{
  let calls=0;
  const r=await evaluateD([line("我常用 Krita"),line("這是借來的電腦")],{
    async complete(messages) {
      const input=JSON.parse(String(messages[1]!.content));
      calls++;
      if (Array.isArray(input)) return "[]";
      assert.equal(input.chat.length,2);
      return JSON.stringify({accept:[],pending:[]});
    }
  },0);
  assert.equal(calls,2);
  assert.equal(r.profiles.size,0);
});

test("常用軟體只使用本人實際使用的名稱，評價另一項產品不能當成常用",async()=>{
  const lines=[line("我最近在用學校提供的 IntelliJ IDEA"),line("其實另一套比較好用")];
  const r=await evaluateD(lines,model([{line:1,field:"常用軟體",value:"另一套",context:[0]}]),0);
  assert.deepEqual(r.profiles.get("A")?.常用軟體?.map(x=>x.value),["IntelliJ IDEA"]);
});

test("硬體規格及作業系統不建立個人記憶",async()=>{
  for(const text of ["我的 GPU 是 RTX 4090","我的 CPU 是 Ryzen 7","我的作業系統是 Windows 11",
    "我的電腦有32GB顯存","我的筆電硬碟還剩32GB","我的桌機有32GB外接磁碟","我電腦16G","我的RAM是32GB"]) {
    const result=await evaluateD([line(text)],{async complete(){assert.fail("不需推論");}},0);
    assert.equal(result.profiles.size,0);
  }
});

test("不用常用軟體保存設備資訊，保留真正的應用程式",async()=>{
  for (const value of ["Windows 11","macOS","RTX 5090","Ryzen 7"]) {
    const r=await evaluateD([line("我常用 "+value)],model([{...app,value}]),0);
    assert.equal(r.profiles.size,0);
  }
  const r=await evaluateD([line("我常用 Windows Terminal")],model([{...app,value:"Windows Terminal"}]),0);
  assert.equal(r.profiles.get("A")?.常用軟體?.[0]?.value,"Windows Terminal");
});

test("倒裝飲食限制只保留完整範圍，不能把店名轉成偏好",async()=>{
  const text="這兩間的炸物我都不能吃";
  const r=await evaluateD([line(text)],model([{line:0,field:"飲食偏好",value:"炸物"}]),0);
  assert.deepEqual(r.profiles.get("A")?.飲食偏好?.map(e=>e.value),[text]);
});

test("可省略空的待確認清單，仍須顯式接受且不允許越界",async()=>{
  const chat=[line("我常用 Blender"),line("我常用 Audacity","B")];
  const review=(response:unknown)=>evaluateD(chat,{async complete(){return JSON.stringify(response);}},0);
  const one=await review({accept:[0]});
  assert.equal(one.profiles.size,1);
  assert.equal(one.profiles.get("A")?.常用軟體?.[0]?.value,"Blender");
  assert.equal((await review({accept:[]})).profiles.size,0);
  await assert.rejects(review({pending:[]}));
  await assert.rejects(review({accept:[2]}));
  await assert.rejects(review({accept:[0],pending:null}));
});

test("習慣用法不必逐字符合欄位線索，仍交給模型提案和獨立複核",async()=>{
  for (const [text,value] of [
    ["我都把 Vim 當筆記本","Vim"],
    ["我說我會刷 Reddit 刷到內容重複","Reddit"],
    ["每天用 Vim 整理檔案","Vim"],
  ] as const) {
    const candidate={...app,value};
    const calls:string[]=[];
    const result=await evaluateD([line(text)],{async complete(messages){
      const input=JSON.parse(String(messages[1]!.content));
      if (Array.isArray(input)) {
        calls.push("提案");
        assert.equal(input[0].text,text);
        return JSON.stringify([candidate]);
      }
      calls.push("複核");
      assert.equal(input.candidates[0].speaker,"A");
      return JSON.stringify({accept:[0]});
    }},0);
    assert.deepEqual(calls,["提案","複核"]);
    assert.equal(result.profiles.get("A")?.常用軟體?.[0]?.value,value);
    const rejected=await evaluateD([line(text)],model([candidate],[]),0);
    assert.equal(rejected.profiles.size,0);
  }
});

test("省略主詞的飲食頻率須有同人原文，不能省略程度或由他人補充",async()=>{
  const food={line:1,field:"飲食偏好",value:"很少喝奶茶",context:[2]};
  const lines=[line("我喜歡喝茶","B"),line("最近很少喝奶茶了"),line("覺得太甜")];
  const r=await evaluateD(lines,model([food]),0);
  assert.equal(r.profiles.get("A")?.飲食偏好?.[0]?.value,food.value);
  assert.equal(r.profiles.has("B"),false);
  for (const p of [{...food,value:"奶茶"},{...food,value:"不喝奶茶"},
    {...food,context:[0]},{...food,speaker:"B"},{...food,field:"稱呼"}]) {
    const bad=await evaluateD(lines,model([p]),0);
    assert.equal(bad.profiles.size,0);
  }
});

test("放寬習慣自述仍排除代答、群體、指令、疑問、單次和含糊的停止",async()=>{
  for (const text of ["朋友每天都用 Vim","最近他很常用 Vim","平常大家都用 Vim","你跟我說我都用 Vim",
    "每天請用 Vim","每天用 Vim 嗎？","我朋友說我常用 Vim","剛剛開 Vim 看了一下","最近很少用 Vim 所以不用了"]) {
    const empty=await evaluateD([line(text)],model([app]),0);
    assert.equal(empty.profiles.size,0,text);
    const result=await evaluateD([line(text)],model([app]),0,initial());
    assert.deepEqual(result.profiles,initial(),text);
    assert.equal(result.decisions.includes("saved"),false,text);
  }
});

test("明確的飲食自述不能替另一句軟體名稱提供使用頻率",async()=>{
  const lines=[line("我正在看著 Vim 的圖示"),line("我都吃拉麵")];
  const food={field:"飲食偏好",value:"拉麵",line:1};
  const r=await evaluateD(lines,model([app,food]),0);
  assert.equal(r.profiles.get("A")?.常用軟體,undefined);
  assert.equal(r.profiles.get("A")?.飲食偏好?.[0]?.value,"拉麵");
});

test("本人描述遊戲執行狀況可提案，目前遊玩仍須通過模型複核",async()=>{
  const game={line:0,field:"目前遊玩",value:"星露谷"};
  for (const text of ["我的星露谷卡成幻燈片","我這邊星露谷一直掉幀","我的星露谷剛進場就掉線"]) {
    const r=await evaluateD([line(text)],model([game]),0);
    assert.equal(r.profiles.get("A")?.目前遊玩?.[0]?.value,game.value);
    const denied=await evaluateD([line(text)],model([game],[]),0);
    assert.equal(denied.profiles.size,0);
  }
  for (const text of ["我朋友的星露谷一直掉線","我以前玩星露谷會掉幀","我看直播星露谷卡到不行","我的星露谷會掉幀嗎？"]) {
    assert.equal((await evaluateD([line(text)],model([game]),0)).profiles.size,0);
  }
});

test("前一句的工具選項不影響本句明確使用習慣，保留本句疑慮、後續修正與模型暫緩",async()=>{
  const candidate={...app,line:1,context:[0]};
  for(const choice of ["Vim 還是 Nano","Nano 或是 Vim"]) {
    const lines=[line(choice),line("Vim 我幾乎每天都開")];
    const r=await evaluateD(lines,model([candidate]),0);
    assert.equal(r.profiles.get("A")?.常用軟體?.[0]?.value,"Vim");
    const unsure=await evaluateD(lines,model([candidate],[],[0]),0);
    assert.deepEqual(unsure.decisions,["pending"]);
  }
  for(const [lines,p] of [
    [[line("我幾乎每天開 Vim 還是 Nano")],app],
    [[line("我幾乎每天開 Vim"),line("還是只是借來用")],{...app,context:[1]}],
    [[line("我想試用 Vim 或是 Nano"),line("Vim 我幾乎每天都開")],candidate],
  ] as const) {
    const r=await evaluateD([...lines],model([p]),0);
    assert.deepEqual(r.decisions,["pending"]);
    assert.equal(r.profiles.get("A")?.常用軟體,undefined);
  }
});

test("單次操作不足以記為常用工具，明確的日常用途可複核寫入",async()=>{
  for(const text of ["我在用Vim看日誌","我正在用 Vim 寫報告","我現在在用 Vim 改設定"]) {
    const r=await evaluateD([line(text)],model([app]),0);
    assert.equal(r.profiles.size,0);
  }
  const habitual=await evaluateD([line("我每天都在用 Vim 改設定")],model([app]),0);
  assert.equal(habitual.profiles.get("A")?.常用軟體?.[0]?.value,"Vim");
  const task=line("我在用 Vim 改設定");
  const linked={...app,context:[1]};
  const own=await evaluateD([task,line("平常就靠這套")],model([linked]),0);
  assert.equal(own.profiles.get("A")?.常用軟體?.[0]?.value,"Vim");
  const other=await evaluateD([task,line("平常就靠這套","B")],model([linked]),0);
  assert.equal(other.profiles.size,0);
  const existing=await evaluateD([task],model([app]),0,initial());
  assert.deepEqual(existing.profiles,initial());
});
