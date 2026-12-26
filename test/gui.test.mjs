import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import {runInNewContext} from 'node:vm'

function setup({deny=false,reason='',missing=false,streaming=false,deferEditor=false}={}) {
  const sent=[],errors=[],buttons={},state={sessionId:'ses_a',opened:0,played:0}
  const bytes=new Uint8Array(100).fill(123)
  const prefs=state.prefs={streaming}
  state.liveCalls=[]
  state.requests=[]
  state.archives=[]
  state.created=[]
  state.tab='draft-1'
  // OpenCode 2.6.7 schedules both calls through composer_later; reads in
  // the callback that requested the edit still see the previous frame.
  const pendingEdits=[]
  const edit=fn=>deferEditor?pendingEdits.push(fn):fn()
  state.frame=()=>{for(const fn of pendingEdits.splice(0))fn()}
  const services={
    Tabs:{Changed:{Connect:f=>state.tabChanged=f},List:()=>[{kind:'draft',id:state.tab,active:true,server:'local'}],
      Open:spec=>{state.openedTab=spec;return 'tab-2'}},
    Workspace:{PickDirectoryAsync:async()=>state.choose},
    App:{PluginDataDir:()=>'D:/plugin',Route:()=>state,RouteChanged:{Connect:f=>state.changed=f}},
    Store:{Value:(key,value)=>({Get:()=>prefs[key]??value,Set:v=>prefs[key]=v})},
    Audio:{Stop(){state.finish?.(false)},PlayBytesAsync:async()=>{
      state.played++
      if(state.failure) throw Error('device unavailable')
      if(state.rejected) return false
      if(state.slow) return new Promise(resolve=>state.finish=resolve)
      return true
    },StartCaptureAsync:async options=>{
      state.max=options.maxSeconds
      state.opened++
      return deny?null:{Cancel(){},Recording:()=>!state.ended,StopAsync:async()=>state.wav||bytes}
    }},
    Composer:{Model:()=>({providerId:state.provider||'openai',modelId:state.model||'gpt-6.3-astra',variant:state.variant||'high'}),Directory:()=>'dir',Agent:()=>'plan',Active:()=>true,
      IsEmpty:()=>!state.image&&!state.text,Text:()=>state.text||'',SetText:s=>state.text=s,
      Submitted:{Connect:f=>state.submitted=f},
       SetSelection:(a,b)=>{edit(()=>{state.selection=[a,b]});return true},
       InsertText:s=>edit(()=>{
         const text=state.text||''
         const [a,b]=state.selection||[text.length,text.length]
         state.text=text.slice(0,a)+s+text.slice(b)
       }),Focus(){state.focused=true}},
    Process:{RunAsync:async spec=>{
      assert.equal(spec.env.ASTRA_EXPECTED,state.text)
      state.onSubmit?.()
      if(state.reject)return {ok:false,code:2}
      state.submits=(state.submits||0)+1
      state.delivered={text:state.text,image:state.image}
      state.text='';state.image=false
      state.submitted({sessionId:state.sessionId,directory:'dir'})
      return {ok:true,stdout:'sent'}
    }},
    Toast:{Error:(m,detail)=>errors.push(detail||m),Info:m=>errors.push(m)},
     Server:{IsLocal:()=>true,RpcAsync:async(_,method,input,options)=>{
       if(method.startsWith('live')){
         state.liveCalls.push({method,input,options})
         return {ok:true,json:{output:await state[method]?.()??{reason:'',id:'stream'}}}
       }
      if(method==='route'){
        state.routeInput=input
        state.routeCalls=(state.routeCalls||0)+1
        state.onRoute?.()
        return {ok:true,json:{output:{reason,format:state.format||'audio'}}}
      }
      if(method==='local'){
        state.local={input,options}
        await state.onLocal?.()
         return {ok:!state.localFails,json:{output:{text:'распознано',reason:''}}}
      }
      if(method==='chunk'){
        if(!input.id)state.parts=[]
        assert.equal(input.id,state.parts.length?'test-id':'')
        assert.equal(input.index,String(state.parts.length))
        assert.ok(input.data.length<=30000)
        if(state.interrupt && state.parts.length===1)return {ok:false}
        state.parts.push(input.data)
        state.onPart?.()
        return {ok:true,json:{output:{id:'test-id',reason:''}}}
      }
      if(method==='release')state.released=input.id
      if(method==='prepare'){
        state.prepared=input
        return {ok:true,json:{output:{tag:'🎙'+'\ufe00'.repeat(64)}}}
      }
      if(method==='transcribe'){
        state.requests.push(input)
        if(state.wait)await new Promise(r=>state.resume=r)
        return {ok:!state.offline,json:{output:{text:'Привет, Astra!'}}}
      }
      if(method==='stage'){
        if(state.stageFails)return {ok:false}
        assert.equal(input.audio,state.wav?'upload:test-id':Buffer.from(bytes).toString('base64'))
      }
      if(method==='archive')state.archives.push(input)
      return {ok:true,json:{output:{reason:method==='confirm'&&(missing||state.confirmFails)?'missing':reason,text:input.transcript||'clip'}}}
    },RequestAsync:async(...args)=>{
      if(args[1].endsWith('/model')){
        assert.equal(args[0],'POST')
        if(state.rejectModel)return {ok:false}
        state.sessionModel=args[2].model
        return {ok:true,status:204}
      }
      if(args[1]==='/api/session'){
        state.created.push(args[2])
        if(state.creating)await new Promise(r=>state.createdResolve=r)
        return {ok:!state.createFails,json:{data:{id:'ses_new'}}}
      }
      sent.push(args);return {ok:true}
    }}
  }
  const ctx={GetService:k=>services[k],CreateSignal:()=>({Fire(){},Version(){}}),AddSlot:p=>state.slot=p,
    AddSettingsPage:p=>state.page=p,AddComposerPill:p=>buttons[p.id]=p,Disposing:{Connect(){}}}
  const src=readFileSync(new URL('../gui/init.ts',import.meta.url),'utf8')
  runInNewContext(stripTypeScriptTypes(src.replace(/^import .*$/gm,'').replace('export default ','')),
     {plugin:{defineWindow:f=>f(ctx)},Date:{now:()=>state.time||0},task:{wait:async()=>{
       if(state.beforeFrame)await state.beforeFrame()
       state.frame()
     },delay(s,f){
       if(s===0.5)state.tick=f
       if(s===0.3)state.poll=f
     },cancel(){}},ui:new Proxy({},{get:()=>((props,children)=>({...props,children}))})})
  const click=k=>buttons[k].run(state)
  return {click,sent,errors,state,buttons}
}
for(const image of [false,true])test(`120s WAV sent in bounded chunks, image=${image}`,async()=>{
  const {state,click,sent}=setup()
  state.wav=Uint8Array.from({length:3840044},(_,i)=>i%251)
  state.image=image
  await click('mic');await click('mic');await click('send')
  assert.equal(state.parts?.length,171)
  assert.ok(Buffer.from(state.parts.join(''),'base64').equals(state.wav))
  assert.equal((image?state.prepared:state.requests[0]).audio,'upload:test-id')
  assert.equal(image?state.submits:sent.length,1)
  assert.equal(state.released,'test-id')
})
test('interrupted transfer retains playable WAV and allows retry',async()=>{
  const {state,click,sent}=setup()
  state.wav=new Uint8Array(100000)
  state.interrupt=true
  await click('mode');await click('mic');await click('mic')
  assert.equal(state.released,'test-id')
  assert.equal(sent.length,0)
  await click('play');assert.equal(state.played,1)
  state.interrupt=false
  await click('send');assert.equal(sent.length,1)
})
test('cancel during transfer releases the buffer and never posts',async()=>{
  const {state,click,sent}=setup()
  state.wav=new Uint8Array(100000)
  state.onPart=()=>click('cancel')
  await click('mode');await click('mic');await click('mic')
  assert.equal(state.parts?.length,1)
  assert.equal(state.released,'test-id')
  assert.equal(sent.length,0)
})
test('a failed stage after upload keeps the recording available for review',async()=>{
  const {state,click,sent}=setup()
  state.wav=new Uint8Array(100000)
  state.stageFails=true
  await click('mode');await click('mic');await click('mic')
  assert.equal(sent.length,0)
  await click('play')
  assert.equal(state.played,1)
  state.stageFails=false
  await click('send')
  assert.equal(sent.length,1)
})
test('capture continues after 45s and requires review at 120s',async()=>{
  const {state,click,buttons,sent}=setup()
  await click('mode');await click('mic')
  assert.equal(state.max,120)
  state.time=119000;state.tick()
  assert.match(buttons.mic.show(state).label,/Стоп/)
  state.time=120000;state.tick()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(buttons.send.show(state).label,'Отправить')
  assert.equal(sent.length,0)
})
for(const draft of [false,true])test(`paste during recording keeps capture and uses native submit: draft=${draft}`,async()=>{
  const {click,press,state,sent}=draft?newChat():setup()
  const run=press||click
  await run('mode')
  await run('mic')
  state.image=true
  state.text=draft?'Подпись':''
  state.tick()
  assert.equal(state.prepared,undefined)
  await run('mic')
  assert.equal(state.prepared.session,draft?'':'ses_a')
  assert.equal(state.prepared.transcribe,'yes')
  assert.equal(state.submits,1)
  assert.equal(state.delivered.text.replace(/[\ufe00-\ufe0f]/g,''),(draft?'Подпись\n':'')+'🎙')
  assert.equal(state.created.length+sent.length,0)
  assert.equal(state.delivered.image,true)
})
test('review does not submit until confirmed, cancellation and rejected submit preserve draft',async()=>{
  const {state,click}=setup()
  state.text='Подпись';state.image=true
  await click('mic');await click('mic')
  assert.equal(state.prepared,undefined)
  await click('cancel')
  assert.equal(state.text,'Подпись');assert.equal(state.image,true)
  await click('mic');await click('mic')
  state.reject=true
  await click('send')
  assert.equal(state.text,'Подпись');assert.equal(state.image,true)
  state.reject=false
  await click('send')
  assert.equal(state.submits,1)
})
function newChat(options){
  const test=setup(options)
  const {state}=test
  state.sessionId=undefined
  const render=()=>state.slot?.at==='new-session.composer.after'?
    state.slot.render({Handler:f=>f},{directory:'dir',server:'local'}):null
  const press=key=>{
    const control=render()?.children.find(x=>x.key===key)
    assert.ok(control,`Missing ${key} in new chat`)
    return control.onPress()
  }
  return {...test,press,render}
}
const flush=()=>new Promise(resolve=>setImmediate(resolve))
test('default streaming warms up before opening in a draft and cancel prevents microphone access',async()=>{
  const {state,press}=newChat()
  delete state.prefs.streaming
  state.format='text'
  let ready
  state.liveReady=()=>new Promise(resolve=>ready=resolve)
  const start=press('mic')
  await flush()
  assert.equal(state.liveCalls[0]?.method,'liveReady')
  assert.equal(state.liveCalls[0].options.timeout,100)
  assert.match(state.slot.render({Handler:f=>f},{directory:'dir'}).children[0].text,/Подготовка/)
  await press('cancel')
  ready({reason:''})
  await start
  assert.deepEqual(state.liveCalls.map(call=>call.method),['liveReady'])
  assert.equal(state.opened,0)
})
test('cancelling an in-flight live opening releases the late session',async()=>{
  const {state,click}=setup({streaming:true})
  state.format='text'
  let opened
  state.liveReady=()=>({id:'late'})
  state.liveStart=()=>new Promise(resolve=>opened=resolve)
  const start=click('mic')
  await flush()
  assert.equal(state.liveCalls[1]?.options.timeout,15)
  await click('cancel')
  assert.equal(state.liveCalls[2]?.input.id,'late')
  opened({id:'late'})
  await start
  assert.equal(state.liveCalls[2]?.method,'liveCancel')
  assert.equal(state.liveCalls[2].input.id,'late')
})
test('switching tabs during warmup blocks liveStart even for the same session',async()=>{
  const {state,click}=setup({streaming:true})
  state.format='text'
  let ready
  state.liveReady=()=>new Promise(resolve=>ready=resolve)
  const start=click('mic')
  await flush()
  state.tab='other-tab'
  state.tabChanged()
  ready({reason:''})
  await start
  assert.deepEqual(state.liveCalls.map(call=>call.method),['liveReady'])
})
for(const auto of [false,true])test(`deferred Desktop edits survive several live results and stop: auto=${auto}`,async()=>{
  const {state,click,errors}=setup({streaming:true,deferEditor:true})
  state.format='text';state.prefs.automatic=auto;state.text='🧰 Привет';state.image=true
  const replies=['Новая','Новая фраза','Новая фраза здесь']
  state.livePoll=()=>({state:'recording',text:replies.shift(),limit:'no'})
  state.liveStop=()=>({state:'final',text:'Новая фраза здесь.',limit:'no'})
  await click('mic')
  for(const expected of [...replies]){
    await state.poll()
    state.frame()
    assert.deepEqual(errors,[])
    assert.equal(state.text,'🧰 Привет\n'+expected)
    assert.equal(state.submits,undefined)
    assert.equal(state.image,true)
  }
  await click('mic')
  state.frame()
  assert.deepEqual(errors,[])
  assert.equal(auto?state.delivered.text:state.text,'🧰 Привет\nНовая фраза здесь.')
  assert.equal(state.submits,auto?1:undefined)
})
test('cancelling in Desktop erases only the pending speech after the editor frame',async()=>{
  const {state,click,errors}=setup({streaming:true,deferEditor:true})
  state.format='text';state.text='уже написано'
  state.livePoll=()=>({state:'recording',text:'фраза',limit:'no'})
  await click('mic')
  await state.poll()
  state.frame()
  await click('cancel')
  state.frame()
  assert.deepEqual(errors,[])
  assert.equal(state.text,'уже написано')
  assert.equal(state.liveCalls.at(-1).method,'liveCancel')
})
for(const action of ['cancel','cancel-final','edit','stop'])test(`Desktop ${action} while a dictation edit is queued`,async()=>{
  const {state,click,errors}=setup({streaming:true,deferEditor:true})
  state.format='text';state.prefs.automatic=true;state.text='🧰 подпись';state.image=true
  state.livePoll=()=>({state:'recording',text:'часть',limit:'no'})
  state.liveStop=()=>({state:'final',text:'полная фраза',limit:'no'})
  await click('mic')
  let release
  state.beforeFrame=()=>new Promise(resolve=>{release=resolve})
  const first=action==='cancel-final'?click('mic'):state.poll()
  await flush()
  assert.equal(typeof release,'function')
  assert.equal(state.text,'🧰 подпись')
  const second=click(action==='stop'?'mic':'cancel')
  await flush()
  assert.equal(state.liveCalls.at(-1).method,action==='stop'?'liveStop':'liveCancel')
  state.beforeFrame=undefined
  state.frame()
  if(action==='edit')state.text='Моя правка'
  release()
  await Promise.all([first,second])
  state.frame()
  assert.deepEqual(errors,[])
  if(action==='stop'){
    assert.equal(state.submits,1)
    assert.deepEqual(state.delivered,{text:'🧰 подпись\nполная фраза',image:true})
  }else{
    assert.equal(state.submits,undefined)
    assert.equal(state.text,action==='edit'?'Моя правка':'🧰 подпись')
    assert.equal(state.image,true)
  }
})
for(const trigger of ['tick','poll'])test(`streaming continues past two minutes and leaves the text at five minutes (${trigger})`,async()=>{
  const {state,press,render,errors}=newChat({streaming:true})
  state.format='text';state.prefs.automatic=true;state.text='draft';state.image=true
  state.liveStart=()=>({id:'stream'})
  state.livePoll=()=>({state:'recording',text:'часть',limit:'no'})
  state.liveStop=()=>({state:'final',text:'полный текст',limit:'no'})
  await press('mic')
  await state.poll?.();await flush()
  assert.equal(state.text,'draft\nчасть')
  for(const time of [120000,299000]){
    state.time=time
    await state[trigger]();await flush()
    assert.match(render().children[0].text,/Стоп/)
    assert.equal(state.text,'draft\nчасть')
    assert.equal(state.submits,undefined)
  }
  state.time=300000
  await state[trigger]();await flush()
  assert.equal(state.liveCalls.at(-1).method,'liveStop')
  assert.equal(state.liveCalls.at(-1).options.timeout,20)
  assert.match(errors[0],/5 минут/)
  assert.equal(state.text,'draft\nполный текст')
  assert.equal(state.image,true)
  assert.equal(state.focused,true)
  assert.equal(state.submits,undefined)
})
test('streaming stops when the editor changes during a poll without undoing edits',async()=>{
  const {state,click}=setup({streaming:true})
  state.format='text';state.prefs.automatic=true
  state.liveStart=()=>({id:'stream'})
  let response
  state.livePoll=()=>new Promise(resolve=>response=resolve)
  await click('mic')
  state.poll?.()
  state.text='ручная правка'
  assert.equal(typeof response,'function')
  response({state:'final',text:'устарело',limit:'no'})
  await flush()
  assert.equal(state.text,'ручная правка')
  assert.equal(state.liveCalls.at(-1).method,'liveCancel')
  assert.equal(state.submits,undefined)
})
test('streaming failure before opening offers TinyASR without capturing audio',async()=>{
  const {state,click,errors}=setup({streaming:true})
  state.format='text'
  state.liveReady=()=>({reason:'Модель недоступна'})
  await click('mic')
  assert.match(errors[0]??'',/Модель недоступна.*TinyASR/)
  assert.equal(state.opened,0)
  assert.deepEqual(state.liveCalls.map(call=>call.method),['liveReady'])
})
test('cancelling live dictation removes only the dictated suffix',async()=>{
  const {state,click}=setup({streaming:true})
  state.format='text';state.text='подпись';state.image=true
  state.liveStart=()=>({id:'stream'})
  state.livePoll=()=>({state:'recording',text:'часть',limit:'no'})
  await click('mic')
  await state.poll();await flush()
  await click('cancel')
  assert.equal(state.text,'подпись')
  assert.equal(state.image,true)
  assert.equal(state.liveCalls.at(-1).method,'liveCancel')
})
test('manual stop after two minutes submits once and ignores the outstanding poll response',async()=>{
  const {state,click}=setup({streaming:true})
  state.format='text';state.prefs.automatic=true
  state.liveStart=()=>({id:'stream'})
  let response
  state.livePoll=()=>new Promise(resolve=>response=resolve)
  state.liveStop=()=>({state:'final',text:'готово',limit:'no'})
  await click('mic')
  state.time=119900
  state.poll()
  state.time=120100
  await click('mic')
  response({state:'final',text:'устарело',limit:'no'})
  await flush()
  assert.equal(state.submits,1)
  assert.equal(state.delivered.text,'готово')
  assert.equal(state.text,'')
  assert.deepEqual(state.liveCalls.map(call=>call.method),['liveReady','liveStart','livePoll','liveStop'])
})
test('idle microphone has only the icon in existing chats and drafts',()=>{
  const {buttons,state}=setup()
  assert.equal(buttons.mic.show(state).label,'🎙')
  assert.equal(newChat().render().children.find(c=>c.key==='mic').text,'🎙')
})
test('format cycles independently on Astra and sends the persisted choice to route',async()=>{
  const {click,buttons,state}=setup()
  const label=()=>buttons.format.show(state).label
  assert.equal(label(),'Формат: авто')
  await click('format')
  assert.equal(label(),'Голос')
  await click('mode')
  assert.equal(label(),'Голос')
  await click('format')
  assert.equal(label(),'Текст')
  assert.equal(state.prefs.format,'text')
  assert.equal(state.routeCalls,undefined)
  await click('mic')
  assert.equal(state.routeInput.mode,'text')
  assert.equal(state.routeInput.provider,'openai')
  assert.equal(state.routeInput.model,'gpt-6.3-astra')
  await click('cancel')
  await click('format')
  assert.equal(label(),'Формат: авто')
})
for(const draft of [false,true])test(`confirmed text goes straight into the editor: draft=${draft}`,async()=>{
  const {click,press,state,sent}=draft?newChat():setup()
  const run=press||click
  state.model='gpt-6.3-terra'
  state.format='text'
  state.text='черновик'
  state.image=true
  state.wav=new Uint8Array(100000)
  await run('mic');await run('mic')
  assert.equal(state.text,'черновик\nраспознано')
  assert.equal(state.local.input.audio,'upload:test-id')
  assert.equal(state.local.options.timeout,120)
  assert.equal(state.released,'test-id')
  assert.equal(state.image,true)
  assert.equal(state.focused,true)
  assert.equal(state.submits,undefined)
  state.text='исправленный черновик'
  state.focused=false
  await run('mic');await run('mic')
  assert.equal(state.text,'исправленный черновик\nраспознано')
  assert.equal(state.image,true)
  assert.equal(state.focused,true)
  assert.equal(state.submits,undefined)
  assert.equal(state.created.length+sent.length,0)
})
test('failed local recognition can be retried without submitting',async()=>{
  const {click,state,buttons,sent}=setup()
  state.format='text'
  state.text='черновик'
  state.image=true
  state.localFails=true
  await click('mic');await click('mic')
  assert.ok(state.local)
  assert.equal(state.text,'черновик')
  assert.equal(buttons.send.show(state).label,'Повторить')
  state.localFails=false
  await click('send')
  assert.equal(state.text,'черновик\nраспознано')
  assert.equal(state.image,true)
  assert.equal(state.focused,true)
  assert.equal(state.submits,undefined)
  assert.equal(sent.length,0)
})
for(const auto of [false,true])test(`text capture at the limit goes into the editor: auto=${auto}`,async()=>{
  const {click,state,sent}=setup()
  state.format='text'
  state.text='черновик'
  state.image=true
  if(auto)await click('mode')
  await click('mic')
  state.time=120000;state.tick()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.text,'черновик\nраспознано')
  assert.equal(state.image,true)
  assert.equal(state.focused,true)
  assert.equal(state.submits,undefined)
  assert.equal(sent.length,0)
})
test('text auto submits once without creating a session; cancel leaves draft untouched',async()=>{
  const {press,state}=newChat()
  state.format='text'
  state.text='черновик'
  state.image=true
  await press('mode')
  await press('mic');await press('cancel')
  assert.equal(state.local,undefined)
  assert.equal(state.text,'черновик');assert.equal(state.image,true)
  await press('mic');await press('mic')
  assert.ok(state.local)
  assert.equal(state.delivered.text,'черновик\nраспознано')
  assert.equal(state.submits,1)
  assert.equal(state.created.length,0)
})
test('cancelling an in-flight local transcription never changes the draft',async()=>{
  const {click,state}=setup()
  state.format='text'
  state.text='черновик'
  state.image=true
  let finish,started
  const recognizing=new Promise(resolve=>{started=resolve})
  state.onLocal=()=>new Promise(resolve=>{finish=resolve;started()})
  await click('mic')
  const stopping=click('mic')
  await Promise.race([recognizing,stopping])
  assert.ok(finish,'Стоп запускает распознавание')
  await click('cancel')
  finish()
  await stopping
  assert.equal(state.text,'черновик')
  assert.equal(state.image,true)
  assert.equal(state.submits,undefined)
})
test('an edit during refused native submission is preserved without re-inserting text',async()=>{
  const {click,state}=setup()
  state.format='text'
  state.text='черновик'
  state.image=true
  state.reject=true
  state.onSubmit=()=>{state.text+=' и правка'}
  await click('mode');await click('mic');await click('mic')
  await click('send')
  assert.equal(state.text,'черновик\nраспознано и правка')
  assert.equal(state.image,true)
  assert.equal(state.submits,undefined)
})
for(const hook of ['onRoute','onLocal'])test(`model change at ${hook} blocks the original operation`,async()=>{
  const {click,state,sent}=setup()
  state.format='text'
  state[hook]=()=>{state.variant='low'}
  await click('mic')
  if(hook==='onRoute')assert.equal(state.opened,0)
  else{await click('mic');assert.ok(state.local)}
  assert.equal(state.submits,undefined)
  assert.equal(state.text,undefined)
  assert.equal(sent.length,0)
})
test('first prompt can be a recording; keep agent, folder and variant',async()=>{
  const {press,state,sent}=newChat()
  await press('mic');await press('mic')
  assert.equal(state.created.length,0)
  await press('send')
  assert.equal(state.created.length,1)
  assert.equal(state.created[0].agent,'plan')
  assert.equal(state.created[0].location.directory,'dir')
  assert.equal(state.created[0].model.variant,'high')
  assert.equal(state.requests[0].session,'ses_new')
  assert.equal(sent[0][1],'/api/session/ses_new/prompt')
  assert.equal(state.openedTab.sessionId,'ses_new')
})
test('cancel in a draft creates no chat, auto mode creates just one',async()=>{
  const {press,state,sent}=newChat()
  await press('mic');await press('cancel')
  assert.equal(state.created.length,0)
  await press('mode');await press('mic');await press('mic')
  assert.equal(state.created.length,1);assert.equal(sent.length,1)
})
test('open the new chat even when audio confirmation fails',async()=>{
  const {press,state,errors}=newChat()
  state.confirmFails=true
  await press('mic');await press('mic');await press('send')
  assert.equal(state.openedTab.sessionId,'ses_new')
  assert.deepEqual(errors,['missing'])
})
test('switch between drafts in same directory during create cannot send',async()=>{
  const {press,state,sent}=newChat()
  state.creating=true
  await press('mic');await press('mic')
  const sending=press('send')
  state.tab='draft-2';state.changed(state);state.createdResolve()
  await sending
  assert.equal(sent.length,0);assert.equal(state.requests.length,0)
})
test('draft keeps recording on failed creation and reuses session on transcript retry',async()=>{
  const {press,state,sent}=newChat()
  state.createFails=true
  await press('mic');await press('mic');await press('send')
  assert.equal(sent.length,0)
  state.createFails=false;state.offline=true
  await press('send');await press('voiceOnly')
  assert.equal(state.created.length,2)
  assert.equal(sent.length,1)
})
test('review plays locally and sends only on confirmation',async()=>{
  const {click,sent,state}=setup()
  await click('mic');await click('mic');await click('play')
  assert.equal(state.played,1);assert.equal(sent.length,0)
  assert.equal(state.requests.length,0)
  await click('send');assert.equal(sent.length,1)
  assert.equal(sent[0][1],'/api/session/ses_a/prompt')
  assert.equal(state.requests[0].session,'ses_a')
  assert.equal(state.requests[0].audio,Buffer.alloc(100,123).toString('base64'))
  assert.equal(sent[0][2].text,'Привет, Astra!')
  assert.equal(state.archives.length,0)
})
test('switch from Sol to Astra synchronizes the session before transcription and voice-only retry',async()=>{
  const {click,state,sent}=setup()
  state.sessionModel={providerID:'openai',id:'gpt-6.2-sol'}
  state.offline=true
  await click('mic');await click('mic');await click('send')
  assert.equal(state.sessionModel.id,'gpt-6.3-astra')
  assert.equal(state.sessionModel.variant,'high')
  assert.equal(state.requests.length,1)
  state.sessionModel={providerID:'openai',id:'gpt-6.2-sol'}
  await click('voiceOnly')
  assert.equal(state.sessionModel.id,'gpt-6.3-astra')
  assert.equal(sent.length,1)
})
test('failed model selection keeps the recording and never posts a label to Sol',async()=>{
  const {click,state,sent}=setup()
  state.rejectModel=true
  await click('mic');await click('mic');await click('send')
  assert.equal(state.requests.length,0)
  assert.equal(sent.length,0)
  await click('play')
  assert.equal(state.played,1)
})
test('transcription failure keeps the WAV and offers audio only',async()=>{
  const {click,state,sent}=setup()
  state.offline=true
  await click('mic');await click('mic');await click('send')
  assert.equal(sent.length,0)
  await click('voiceOnly');assert.equal(sent.length,1)
  assert.equal(state.requests.length,1)
})
test('navigation while transcribing prevents a post',async()=>{
  const {click,state,sent}=setup()
  state.wait=true
  await click('mic');await click('mic')
  const sending=click('send')
  await new Promise(resolve=>setImmediate(resolve))
  state.sessionId='ses_b';state.changed(state);state.resume()
  await sending;assert.equal(sent.length,0)
})
test('enabling archive during transcription cannot save this recording',async()=>{
  const {click,state,sent}=setup()
  state.wait=true
  await click('mic');await click('mic')
  const sending=click('send')
  await new Promise(resolve=>setImmediate(resolve))
  state.prefs.archive=true;state.resume()
  await sending
  assert.equal(sent.length,1)
  assert.equal(state.archives.length,0)
})
test('disabled transcript sends audio without a second request',async()=>{
  const {click,state,sent}=setup()
  state.prefs.transcribe=false
  await click('mic');await click('mic');await click('send')
  assert.equal(state.requests.length,0);assert.equal(sent.length,1)
})
test('settings opt in, folder picker and retention',async()=>{
  const {state,click}=setup()
  const render=()=>state.page.render({Handler:f=>f},{}).children
  const control=id=>render().find(x=>x.id===id).children
  assert.equal(control('archive').checked,false)
  assert.equal(control('transcribe').checked,true)
  control('transcribe').onChange({checked:false})
  state.choose='D:/my recordings'
  await control('folder').onPress()
  control('archive').onChange({checked:true})
  control('retention').onChange({value:'30'})
  await click('mic');await click('mic');await click('send')
  assert.equal(state.requests.length,0)
  assert.equal(state.archives.length,1)
  assert.equal(state.archives[0].folder,state.choose)
  assert.equal(state.archives[0].days,'30')
})
test('missing confirmation or cancellation never archives',async()=>{
  const {state,click}=setup({missing:true})
  Object.assign(state.prefs,{archive:true,folder:'D:/records'})
  await click('mic');await click('mic');await click('cancel')
  await click('mic');await click('mic');await click('send')
  assert.equal(state.archives.length,0)
})
for(const action of ['send','cancel','play']){
  test(`intentional ${action} during playback is not an error`,async()=>{
    const {click,errors,state}=setup()
    state.slow=true
    await click('mic');await click('mic')
    const playback=click('play')
    const stop=click(action)
    if(action==='play' && state.played>1) assert.fail('duplicate playback')
    await Promise.all([playback,stop])
    assert.deepEqual(errors,[])
  })
}
test('real player failures allow retry and keep the recording',async()=>{
  const {click,errors,state,sent}=setup()
  await click('mic');await click('mic')
  state.failure=true;await click('play')
  assert.match(errors[0],/device unavailable/)
  state.failure=false;state.rejected=true;await click('play')
  assert.equal(errors.length,2)
  state.rejected=false;await click('play')
  assert.equal(errors.length,2);assert.equal(sent.length,0)
  await click('send');assert.equal(sent.length,1)
})
test('auto mode stops once',async()=>{
  const {click,sent}=setup()
  await click('mode');await click('mic');await Promise.all([click('mic'),click('mic')])
  assert.equal(sent.length,1)
})
test('denial and incompatible transport',async()=>{
  for(const opts of [{deny:true},{reason:'blocked'}]){
    const {click,sent,state,errors}=setup(opts)
    await click('mic');await click('mic')
    assert.equal(sent.length,0);assert.equal(errors.length,2)
    assert.equal(state.opened,opts.deny?2:0)
  }
})
test('cancel and navigation discard clip',async()=>{
  const {click,sent,state,errors}=setup()
  await click('mic');await click('cancel');await click('send')
  await click('mic');await click('mic');state.sessionId='ses_b';state.changed(state)
  await click('send');assert.equal(sent.length,0)
  assert.equal(errors.length,1)
})
test('limit reached before manual stop requires review',async()=>{
  const {click,sent,state}=setup()
  await click('mode');await click('mic');state.ended=true
  await click('mic');assert.equal(sent.length,0)
  await click('send');assert.equal(sent.length,1)
})
test('warn about missing audio despite accepted prompt',async()=>{
  const {click,errors}=setup({missing:true})
  await click('mode');await click('mic');await click('mic')
  assert.equal(errors.length,1)
})
