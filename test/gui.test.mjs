import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import {runInNewContext} from 'node:vm'

function setup({deny=false,reason='',missing=false}={}) {
  const sent=[],errors=[],buttons={},state={sessionId:'ses_a',opened:0,played:0}
  const bytes=new Uint8Array(100).fill(123)
  const prefs=state.prefs={}
  state.requests=[]
  state.archives=[]
  const services={
    Workspace:{PickDirectoryAsync:async()=>state.choose},
    App:{PluginDataDir:()=>'D:/plugin',Route:()=>state,RouteChanged:{Connect:f=>state.changed=f}},
    Store:{Value:(key,value)=>({Get:()=>prefs[key]??value,Set:v=>prefs[key]=v})},
    Audio:{Stop(){state.finish?.(false)},PlayBytesAsync:async()=>{
      state.played++
      if(state.failure) throw Error('device unavailable')
      if(state.rejected) return false
      if(state.slow) return new Promise(resolve=>state.finish=resolve)
      return true
    },StartCaptureAsync:async()=>{
      state.opened++
      return deny?null:{Cancel(){},Recording:()=>!state.ended,StopAsync:async()=>bytes}
    }},
    Composer:{Model:()=>({providerId:'openai',modelId:'gpt-6.3-astra'}),Directory:()=>'dir'},
    Toast:{Error:(m,detail)=>errors.push(detail||m),Info:m=>errors.push(m)},
    Server:{IsLocal:()=>true,RpcAsync:async(_,method,input)=>{
      if(method==='transcribe'){
        state.requests.push(input)
        if(state.wait)await new Promise(r=>state.resume=r)
        return {ok:!state.offline,json:{output:{text:'Привет, Astra!'}}}
      }
      if(method==='stage')assert.equal(input.audio,Buffer.from(bytes).toString('base64'))
      if(method==='archive')state.archives.push(input)
      return {ok:true,json:{output:{reason:method==='confirm'&&missing?'missing':reason,text:input.transcript||'clip'}}}
    },RequestAsync:async(...args)=>{
      sent.push(args);return {ok:true}
    }}
  }
  const ctx={GetService:k=>services[k],CreateSignal:()=>({Fire(){},Version(){}}),
    AddSettingsPage:p=>state.page=p,AddComposerPill:p=>buttons[p.id]=p,Disposing:{Connect(){}}}
  const src=readFileSync(new URL('../gui/init.ts',import.meta.url),'utf8')
  runInNewContext(stripTypeScriptTypes(src.replace(/^import .*$/gm,'').replace('export default ','')),
    {plugin:{defineWindow:f=>f(ctx)},task:{delay(){},cancel(){}},ui:new Proxy({},{get:()=>((props,children)=>({...props,children}))})})
  const click=k=>buttons[k].run(state)
  return {click,sent,errors,state,buttons}
}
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
  state.sessionId='ses_b';state.changed(state);state.resume()
  await sending;assert.equal(sent.length,0)
})
test('enabling archive during transcription cannot save this recording',async()=>{
  const {click,state,sent}=setup()
  state.wait=true
  await click('mic');await click('mic')
  const sending=click('send')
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
