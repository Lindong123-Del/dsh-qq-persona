import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ProactiveChat, beijingClock, proactiveEligibility, parseProactiveDecision, decideProactive } from '../lib/proactive.js'
const HOUR=3_600_000
const start=Date.parse('2026-10-29T02:00:00Z') // 北京10:00
const config={enabled:true,idleHours:2,dailyLimit:2,startHour:9,endHour:23}

function harness(overrides={}) {
  let now=start
  let disk={contacts:{}}
  let decisions=0
  const deliveries=[],records=[]
  const deps={config,stored:disk,now:()=>now,save:async state=>{disk=structuredClone(state)},
    decide:async()=>{decisions++;return {ok:true,messages:['上次那本书，我还想接着听。','你有空再聊就好。']}},
    deliver:async(umo,text)=>{deliveries.push({umo,text});return {ok:true}},
    record:async(umo,text)=>records.push({umo,text}),
    withContact:async(_umo,run)=>run(),isBusy:()=>false,isMaster:umo=>umo.startsWith('master:'),pause:async()=>{},...overrides}
  const chat=new ProactiveChat(deps)
  return {chat,deps,deliveries,records,disk:()=>disk,decisions:()=>decisions,advance:ms=>{now+=ms}}
}

test('proactive: 北京时区时段、两小时空闲、每日上限、未回复与决定间隔', () => {
  const entry={lastInboundAt:start-3*HOUR}
  assert.deepEqual(beijingClock(start),{day:'2026-10-29',hour:10})
  assert.equal(proactiveEligibility(entry,start,config),'')
  assert.equal(proactiveEligibility(entry,Date.parse('2026-10-29T15:00:00Z'),config),'quiet-hours')
  assert.equal(proactiveEligibility({...entry,lastReplyAt:start-HOUR},start,config),'recent-chat')
  assert.equal(proactiveEligibility({...entry,awaitingReply:true},start,config),'awaiting-reply')
  assert.equal(proactiveEligibility({...entry,day:'2026-10-29',count:2},start,config),'daily-limit')
  assert.equal(proactiveEligibility({...entry,lastCheckAt:start-1000},start,config),'recent-check')
  assert.equal(proactiveEligibility({...entry,checkDay:'2026-10-29',checkCount:4},start,config),'decision-limit')
})

test('proactive: JSON决定可选择安静，非法格式、截断和敏感消息拒发', async () => {
  assert.deepEqual(parseProactiveDecision('{"send":false}'),{ok:true,messages:[]})
  assert.equal(parseProactiveDecision('直接发这句').ok,false)
  assert.equal(parseProactiveDecision('{"send":true,"messages":["看 https://example.com"]}').ok,false)
  let request
  const llm={async *stream(input){request=input;yield {type:'reasoning-delta',text:'不可发送的推理'};yield {type:'text-delta',index:0,text:'{"send":true,'};yield {type:'text-delta',index:0,text:'"messages":["想起上次聊的书了。"]}'};yield {type:'finish',reason:{kind:'stop'}}}}
  const result=await decideProactive(llm,{provider:'test',model:'test',card:'温和坦率',state:{mood:'平静'},memory:'未完：读书',address:'主人',now:start})
  assert.equal(result.ok,true)
  assert.deepEqual(result.messages,['想起上次聊的书了。'])
  assert.equal(request.messages.length,2)
  assert.deepEqual(request.tools,[])
  assert.doesNotMatch(request.messages.map(m=>JSON.stringify(m)).join(''),/不可发送的推理/)
  const incomplete={async *stream(){yield {type:'text-delta',index:0,text:'{"send":false}'};yield {type:'finish',reason:{kind:'error'}}}}
  assert.equal((await decideProactive(incomplete,{card:'',state:{},memory:'',address:'主人',now:start})).ok,false)
})

test('proactive: 只找主人，重启后不追发，主动消息入记忆及续聊备注', async () => {
  const h=harness()
  await h.chat.inbound('other:a');h.advance(3*HOUR);await h.chat.tick()
  assert.equal(h.decisions(),0)
  await h.chat.inbound('master:a');h.advance(2*HOUR);await h.chat.tick()
  assert.equal(h.deliveries.length,2)
  assert.equal(h.records.length,2)
  assert.match(h.chat.notice('master:a').text,/上次那本书.*\n你有空/s)
  h.advance(3*HOUR)
  const resumed=new ProactiveChat({...h.deps,stored:h.disk()})
  await resumed.tick()
  assert.equal(h.deliveries.length,2)
  assert.equal(h.decisions(),1)
})

test('proactive: 没话可说不发、不会每次定时检查都请求模型', async () => {
  const h=harness({decide:async()=>({ok:true,messages:[]})})
  await h.chat.inbound('master:a');h.advance(2*HOUR);await h.chat.tick()
  const checked=h.disk().contacts['master:a'].checkCount
  h.advance(5*60_000);await h.chat.tick()
  assert.equal(h.disk().contacts['master:a'].checkCount,checked)
  assert.equal(h.deliveries.length,0)
})

test('proactive: 新消息打断生成与连发；已有会话不会被另一旧入口绕过', async () => {
  let resolveDecision
  const h=harness({decide:()=>new Promise(resolve=>{resolveDecision=resolve})})
  await h.chat.inbound('master:a');h.advance(2*HOUR)
  const work=h.chat.tick()
  while(!resolveDecision)await new Promise(resolve=>setImmediate(resolve))
  await h.chat.inbound('master:a')
  resolveDecision({ok:true,messages:['已经过时的招呼']});await work
  assert.equal(h.deliveries.length,0)
  const k=harness()
  await k.chat.inbound('master:old');k.advance(HOUR);await k.chat.inbound('master:new')
  k.advance(2*HOUR);await k.chat.tick();k.advance(3*HOUR);await k.chat.tick()
  assert.equal(k.decisions(),1)
  assert.equal(k.deliveries[0].umo,'master:new')
})

test('proactive: 存盘失败不发送，HTTP结果不确定也不自动补发', async () => {
  const h=harness({deliver:async()=>({ok:false,reason:'timeout'})})
  await h.chat.inbound('master:a');h.advance(2*HOUR);await h.chat.tick();h.advance(3*HOUR);await h.chat.tick()
  assert.equal(h.decisions(),1)
  assert.equal(h.disk().contacts['master:a'].awaitingReply,true)
  const k=harness()
  await k.chat.inbound('master:a');k.advance(2*HOUR)
  k.chat.save=async()=>{throw Error('disk full')}
  await k.chat.tick()
  assert.equal(k.deliveries.length,0)
})

test('proactive: 切换私聊入口不重置每日两次上限；离线不花模型调用',async()=>{
  const h=harness()
  await h.chat.inbound('master:a');h.advance(2*HOUR);await h.chat.tick()
  await h.chat.inbound('master:b');h.advance(2*HOUR)
  h.chat.decide=async()=>({ok:true,messages:['还有个关于故事的小想法。']})
  await h.chat.tick()
  await h.chat.inbound('master:c');h.advance(2*HOUR);await h.chat.tick()
  assert.equal(h.disk().budget.count,2)
  assert.equal(h.deliveries.length,3)
  const k=harness({ready:async()=>false})
  await k.chat.inbound('master:a');k.advance(2*HOUR);await k.chat.tick()
  assert.equal(k.decisions(),0)
})

test('proactive: 连发中收到新私聊时，只保留已发气泡；关闭时不再发送',async()=>{
  const h=harness()
  h.chat.pause=async()=>h.chat.inbound('master:a')
  await h.chat.inbound('master:a');h.advance(2*HOUR);await h.chat.tick()
  assert.equal(h.deliveries.length,1)
  assert.equal(h.records.length,1)
  const k=harness()
  await k.chat.inbound('master:a');k.advance(2*HOUR);k.chat.stop();await k.chat.tick()
  assert.equal(k.deliveries.length,0)
})
