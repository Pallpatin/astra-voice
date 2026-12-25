import {test} from 'node:test'
import assert from 'node:assert/strict'
import plugin from '../server.mjs'

async function setup(t, overrides={}){
  let methods
  const model={providerID:'openai',id:'gpt-6.3-astra',capabilities:{input:['text','audio']},
    package:'@opencode/ai/providers/openai/responses',settings:{baseURL:'https://chatgpt.com/backend-api/codex'},...overrides}
  const stop=await plugin.setup({
    model:{list:async()=>({data:[model]})},
    session:{hook:async()=>({dispose(){}})},
    rpc:{register:async(_,m)=>{methods=m;return {dispose(){}}}}
  })
  t.after(stop)
  return methods
}
test('Astra: text is an independent choice, auto and voice use verified audio',async t=>{
  const rpc=await setup(t)
  for(const mode of ['auto','audio','text']){
    const result=await rpc.route({mode,provider:'openai',model:'gpt-6.3-astra'})
    assert.equal(result.format,mode==='text'?'text':'audio')
    assert.equal(result.reason,'')
  }
})
test('unverified connections: auto stays local and explicit audio reports a reason',async t=>{
  for(const opt of [{id:'gpt-6-luna'},{id:'gpt-6.1-terra'},{id:'gpt-6.2-sol'},{id:'gpt-6.3-astra-fast'},
    {settings:{baseURL:'https://api.openai.com/v1'}},{capabilities:{input:['text']}}]){
    const rpc=await setup(t,opt)
    const target={provider:'openai',model:opt.id||'gpt-6.3-astra'}
    assert.deepEqual(await rpc.route({...target,mode:'auto'}),{format:'text',reason:''})
    assert.ok((await rpc.route({...target,mode:'audio'})).reason)
  }
})
test('invalid local recording produces no text or cloud request',async t=>{
  const rpc=await setup(t)
  const result=await rpc.local({audio:'upload:missing'})
  assert.ok(result.reason)
  assert.equal(result.text,'')
})
