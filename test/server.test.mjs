import {test} from 'node:test'
import assert from 'node:assert/strict'
import {check, queue} from '../server.mjs'

const model = {id:'gpt-6.3-astra',providerID:'openai',package:'@opencode/ai/providers/openai/responses',settings:{baseURL:'https://chatgpt.com/backend-api/codex'}}
test('only supported audio route',()=>{
  assert.equal(check(model,true),'')
  assert.match(check(model,false),/WebSocket/)
  assert.match(check({...model,settings:{baseURL:'https://api.openai.com/v1'}},true),/api.openai.com/)
  assert.ok(check({...model,settings:{...model.settings,transport:'http'}},true))
})
test('session-bound, one use, exact payload, no history rewrite',async()=>{
  const q=queue()
  const id=q.stage('ses_A','YWJj')
  const frame=JSON.stringify({model:model.id,input:[{role:'user',content:[{type:'input_text',text:id}]}]})
  const event={kind:'primary',model,sessionID:'ses_B',frame}
  q.inject(event)
  assert.equal(event.frame,frame)
  event.sessionID='ses_A'
  q.inject(event)
  assert.equal(JSON.parse(event.frame).input[0].content[1].audio_url,'data:audio/wav;base64,YWJj')
  assert.ok(await q.confirm('ses_B',id))
  assert.equal(await q.confirm('ses_A',id),'')
  assert.ok(await q.confirm('ses_A',id))
  event.frame=frame
  q.inject(event)
  assert.equal(event.frame,frame)
})
