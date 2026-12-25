import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import {runInNewContext} from 'node:vm'

function setup({deny=false,reason='',missing=false}={}) {
  const sent=[],errors=[],buttons={},state={sessionId:'ses_a',opened:0,played:0}
  const bytes=new Uint8Array(100).fill(123)
  let auto=false
  const services={
    App:{Route:()=>state,RouteChanged:{Connect:f=>state.changed=f}},
    Store:{Value:()=>({Get:()=>auto,Set:v=>auto=v})},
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
    Toast:{Error:(m,detail)=>errors.push(detail||m)},
    Server:{IsLocal:()=>true,RpcAsync:async(_,method,input)=>{
      if(method==='stage')assert.equal(input.audio,Buffer.from(bytes).toString('base64'))
      return {ok:true,json:{output:{reason:method==='confirm'&&missing?'missing':reason,text:'clip'}}}
    },RequestAsync:async(...args)=>{sent.push(args);return {ok:true}}}
  }
  const ctx={GetService:k=>services[k],CreateSignal:()=>({Fire(){},Version(){}}),
    AddComposerPill:p=>buttons[p.id]=p,Disposing:{Connect(){}}}
  const src=readFileSync(new URL('../gui/init.ts',import.meta.url),'utf8')
  runInNewContext(stripTypeScriptTypes(src.replace(/^import plugin .*$/m,'').replace('export default ','')),
    {plugin:{defineWindow:f=>f(ctx)},task:{delay(){},cancel(){}}})
  const click=k=>buttons[k].run(state)
  return {click,sent,errors,state,buttons}
}
test('review plays locally and sends only on confirmation',async()=>{
  const {click,sent,state}=setup()
  await click('mic');await click('mic');await click('play')
  assert.equal(state.played,1);assert.equal(sent.length,0)
  await click('send');assert.equal(sent.length,1)
  assert.equal(sent[0][1],'/api/session/ses_a/prompt')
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
