import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openProfiles } from "../bot-memory.ts";
import { ChatEngine } from "../../src/core/chat.js";
import { voicePreferences, type Member } from "../../src/memory/working.js";
import { MemoryStore } from "../../src/memory/memory.js";
import { buildTextReplyContext } from "../../src/discord/reply-context.js";
import { handleSlashCommand } from "../../src/discord/discord.js";
import { MessageFlags } from "discord.js";

const guildId = "100000000000000001";
const channelId = "200000000000000002";
const a = { guildId, userId: "300000000000000003" };
const b = { guildId, userId: "400000000000000004" };
const c = { ...a, guildId: "500000000000000005" };
const channels = new Set([channelId]);

async function setup(t: TestContext, ttlDays = 0) {
  const db = new DatabaseSync(":memory:");
  let now = 10000;
  const requests: string[] = [];
  const changed: Member[] = [];
  const profiles = await openProfiles(".", { database:db,
    auto: true, ttlDays, channels, isIdle: () => true, changed: member => changed.push(member),
    client: { async complete(messages) {
      const data = JSON.parse(String(messages[1]!.content));
      if (data.candidates) {
        requests.push("複核");
        return JSON.stringify(data.candidates[0].value==="Nano"?{accept:[],pending:[0]}:{accept:[0]});
      }
      requests.push(Array.isArray(data)?"提案":"未預期的格式");
      const line=data.length-1;
      const {text}=data[line];
      if (text.includes("星露谷")) return JSON.stringify([{line,field:"目前遊玩",value:"星露谷"}]);
      if (text.includes("Vim")) return JSON.stringify([{line,field:"常用軟體",value:"Vim",context:[0]}]);
      if (text.includes("Calc")) return JSON.stringify([{line,field:"常用軟體",value:"Calc"}]);
      if (text.includes("游泳")) return JSON.stringify([{line,field:"興趣",value:"游泳"}]);
      return "[]";
    } },
  }, () => ++now);
  t.after(async () => { await profiles.close(); db.close(); });
  const learn = async (who: Member, text: string, answer = "", channel = channelId, at = ++now) => {
    const session = profiles.observe(who, channel);
    await profiles.learn({ ...who, text, answer, session, channelId:channel, at, id:"1000000000000" + now });
  };
  return { profiles, learn, requests, changed, advance(ms: number) { now += ms; } };
}

test("即時本人短答只複核 Bot 的單一提問，不採用推測、敏感、否定、模稜兩可或過期問答",async t=>{
  const {profiles,requests,advance}=await setup(t);
  let n=0;
  const ask=async(text:string,answer:string,delay=10,only=true)=>{
    const at=200001+(n++)*20;
    await profiles.learn({...a,channelId,session:profiles.observe(a,channelId),id:String(700000000000000000n+BigInt(n)),
      question:{at:at-delay,text},at,text:answer,answer:"",confirmationOnly:only});
  };
  const question="你常用 Krita 嗎？";
  await ask("我猜你喜歡玩 APEX！","對啊");
  await ask("你現在用的顯卡是 RTX 5090 嗎？","對啊");
  await ask("你的作業系統是 Windows 嗎？","是");
  await ask("你常用 Windows 11 嗎？","對啊");
  await ask("你朋友常用 Krita 嗎？","對啊");
  await ask("你喜歡玩 APEX 還是 LoL 嗎？","是");
  await ask("你喜歡玩什麼？","是的");
  await ask("你喜歡玩 APEX 嗎？你喜歡吃麵嗎？","對");
  await ask("你常用密碼管理器嗎？","是啊");
  await ask(question,"不是");
  await ask(question,"對啊才怪",10,false);
  await ask(question,"對啊？",10,false);
  await ask(question,"好像吧");
  await ask(question,"對啊",120001);
  assert.deepEqual(await profiles.view(a),{facts:[],pending:[]});
  assert.equal(requests.length,0);
  await ask(question,"對啊。");
  await ask("你現在還在玩 APEX 嗎？","沒錯",10,false);
  await ask("你也喜歡吃拉麵嗎？","是的");
  await ask("你常用 Nano 嗎？","對");
  assert.deepEqual(requests,["複核","複核","複核","複核"]);
  assert.deepEqual((await profiles.view(a)).facts.map(f=>f.value).sort(),["APEX","Krita","拉麵"]);
  assert.deepEqual((await profiles.view(b)).facts,[]);
  advance(30*86400000+200000);
  assert.equal((await profiles.view(a)).facts.some(f=>f.value==="APEX"),false);
});

test("確認不能覆寫手動記憶，忘記之前的問題不能用事後短答復原",async t=>{
  const {profiles,requests,advance}=await setup(t);
  const ask=async(at:number)=>profiles.learn({...a,channelId,session:profiles.observe(a,channelId),
    id:String(700000000000000000n+BigInt(at)),question:{at,text:"你常用 Krita 嗎？"},
    at:at+100,text:"對啊",answer:""});
  await profiles.manage(a,"remember","常用軟體","Krita");
  await ask(10002);
  assert.equal((await profiles.view(a)).facts[0]?.value,"Krita");
  advance(30);
  await profiles.manage(a,"forget","常用軟體");
  await ask(10003);
  assert.deepEqual(await profiles.view(a),{facts:[],pending:[]});
  assert.deepEqual(requests,[]);
});

test("同頻道換人、相同名稱與跨伺服器隔離，原本的個人資料不殘留在快取", async t => {
  const { profiles } = await setup(t);
  await profiles.manage(a, "remember", "稱呼", "甲專用稱呼");
  await profiles.manage(b, "remember", "稱呼", "乙專用稱呼");
  const calls: string[] = [];
  const layouts: string[] = [];
  const engine = new ChatEngine({ persona: "魚", contextTokens: 8000, maxOutputTokens: 500,
    queueMaxPending: 3, historyMaxMessages: 6, onPromptLayout: info => layouts.push(info.mode),
    completer: { async complete(messages) { calls.push(JSON.stringify(messages)); return "嗨"; } },
  });
  async function ask(member: Member) {
    const ctx = await buildTextReplyContext({ workingMemory: profiles }, {
      guildId: member.guildId, channelId, authorId: member.userId, speaker: "同名",
      baseText: "你好", isMemoryChannel: true,
    });
    return engine.reply(channelId, "你好", "同名", ctx.replyOptions);
  }
  await ask(a);
  await ask(a);
  await ask(b);
  await ask(c);
  assert.deepEqual(layouts, ["rebuild","append","rebuild","rebuild"]);
  assert.match(calls[0]!, /甲專用稱呼/);
  assert.doesNotMatch(calls[2]!, /甲專用稱呼/);
  assert.match(calls[2]!, /乙專用稱呼/);
  assert.doesNotMatch(calls[3]!, /專用稱呼/);
  await profiles.manage(a, "clear");
  assert.deepEqual((await profiles.view(a)).facts, []);
  assert.equal((await profiles.view(b)).facts.length, 1);
});

test("Discord 自動記憶只用提案與複核，保留本人原句、停玩、還原與手動保護",async t=>{
  const {profiles,learn,requests,changed}=await setup(t);
  await learn(a,"我的星露谷卡到不能動");
  assert.deepEqual(requests,["提案","複核"]);
  assert.deepEqual((await profiles.view(a)).facts,[{key:"目前遊玩",value:"星露谷",source:"channel",evidence:true}]);
  await learn(a,"我現在在玩原神，星露谷 已經退坑了");
  assert.deepEqual((await profiles.view(a)).facts.map(f=>f.value).sort(),["原神","星露谷"].sort());
  assert.equal((await profiles.view(a)).facts.find(f=>f.value==="星露谷")?.key,"曾經遊玩");
  assert.equal(await profiles.manage(a,"undo"),"restored");
  assert.deepEqual((await profiles.view(a)).facts.map(f=>f.key),["目前遊玩"]);
  await profiles.manage(a,"remember","常用軟體","Vim");
  await learn(a,"Vim 我現在不用了");
  assert.equal((await profiles.view(a)).facts.find(f=>f.value==="Vim")?.source,"manual");
  assert.deepEqual(await profiles.view(b),{facts:[],pending:[]});
  assert.equal(changed.length,4);
});

test("本人前句比較不阻擋新的工具習慣，當下用途不記，待確認不放進正式檔案",async t=>{
  const {profiles,learn,requests}=await setup(t);
  await learn(a,"Nano 還是 Vim");
  await learn(a,"Vim 我幾乎每天都開");
  await learn(b,"我在用 Calc 看影片");
  await learn(c,"我常用 Nano");
  assert.deepEqual(requests,["提案","複核","提案","複核"]);
  assert.deepEqual((await profiles.view(a)).facts.map(f=>f.value),["Vim"]);
  assert.deepEqual(await profiles.view(b),{facts:[],pending:[]});
  assert.deepEqual(await profiles.view(c),{facts:[],pending:[{key:"常用軟體",value:"Nano"}]});
  assert.equal(await profiles.manage(c,"dismiss","常用軟體"),"dismissed");
});

test("背景只處理允許頻道的本人自述，插話切斷短答，忘記後拒絕延遲事件", async t => {
  const { profiles, learn, requests } = await setup(t);
  await learn(a, "我的興趣是游泳", "", "600000000000000006");
  assert.equal(requests.length, 0);
  await learn(a, "我最近換回覆語言了", "改成哪種語言？");
  profiles.observe(b, channelId);
  await learn(a, "日文 啊");
  assert.equal((await profiles.view(a)).facts.length, 0);
  await learn(a, "我最近換回覆語言了", "改成哪種語言？");
  await learn(a, "日文 啊");
  assert.equal((await profiles.view(a)).facts[0]?.value, "日文");
  await learn(a, "忘記 偏好語言");
  assert.equal((await profiles.view(a)).facts.length, 1);
  await profiles.manage(a,"forget","偏好語言");
  assert.equal(await profiles.manage(a,"undo"), "unavailable");
  await profiles.manage(a,"clear");
  await learn(a,"我的興趣是游泳","",channelId, 1);
  assert.deepEqual(await profiles.view(a), {facts:[],pending:[]});
});

test("本人再開口後才完成前一則回覆，不能把插話前的追問接到短答", async t => {
  const { profiles } = await setup(t);
  const first = profiles.observe(a, channelId);
  profiles.observe(b, channelId);
  const next = profiles.observe(a, channelId);
  await profiles.learn({ ...a, channelId, session: first, id: "100000000000000001", at: 9998,
    text: "我最近換回覆語言了", answer: "改成哪種語言？" });
  await profiles.learn({ ...a, channelId, session: next, id: "100000000000000002", at: 9999,
    text: "日文 啊", answer: "" });
  assert.deepEqual(await profiles.view(a), { facts: [], pending: [] });
});

test("斜線指令使用私人回覆，固定欄位與舊資料一起列出且兩邊都能忘記", async t => {
  const { profiles } = await setup(t);
  const legacy = new MemoryStore(":memory:");
  t.after(() => legacy.close());
  const replies: string[] = [];
  const command = async (commandName:string, key="", value="") => handleSlashCommand({
    guildId, channelId, userId:a.userId, commandName,
    getStringOption: name => name === "名稱" ? key : value,
    deferReply: async o => assert.equal(o.flags, MessageFlags.Ephemeral),
    editReply: async o => { replies.push(o.content); },
    reply: async () => assert.fail("不應公開回覆"),
  }, { mode:"blacklist", channels:new Set() }, {
    reply: async () => "", resetChannel() {},
  }, { workingMemory:profiles, memoryStore:legacy });
  await command("remember", "飲料", "烏龍");
  await command("remember", "偏好語言", "英文");
  await command("remember", "偏好語言", "日文");
  await command("memories");
  assert.match(replies.at(-1)!, /飲料=烏龍/);
  assert.match(replies.at(-1)!, /偏好語言=日文/);
  assert.match(replies.at(-1)!, /偏好語言=英文/);
  await command("forget","偏好語言");
  await command("memories");
  assert.equal(replies.at(-1), "飲料=烏龍");
  await command("remember","稱呼","小明");
  await command("forget-all");
  await command("memories");
  assert.match(replies.at(-1)!, /沒有儲存/);
});

test("語音只讀白名單內單人偏好，欄位過期後不再帶入", async t => {
  const { profiles, advance } = await setup(t,1);
  await profiles.manage(a, "remember", "語音偏好", "講慢一點");
  await profiles.manage(a, "remember", "興趣", "不應揭露");
  const get = (users:string[],room=channelId) => voicePreferences(profiles,channels,guildId,room,new Set(users));
  const prompt = (await get([a.userId])).formatMemory!(600);
  assert.match(prompt!, /講慢一點/);
  assert.doesNotMatch(prompt!, /不應揭露/);
  assert.equal((await get([a.userId,b.userId])).formatMemory,undefined);
  assert.equal((await get([a.userId],"600000000000000006")).formatMemory,undefined);
  advance(86400001);
  assert.deepEqual((await profiles.view(a)).facts,[]);
});
