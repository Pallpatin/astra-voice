import {test} from 'node:test'
import assert from 'node:assert/strict'
import {check, queue} from '../server.mjs'
import plugin from '../server.mjs'

test('transient generation isolates history and receives original WAV',async()=>{
  const hooks={},audio=Buffer.alloc(100)
  audio.write('RIFF');audio.write('WAVE',8)
  const silence=audio.toString('base64')
  audio[73]=100
  const data=audio.toString('base64')
  let methods
  const cleanup=await plugin.setup({
    model:{list:async()=>({data:[model]})},
    rpc:{register:async(_,m)=>{methods=m;return {dispose(){}}}},
    session:{hook:async(k,f)=>{hooks[k]=f;return {dispose(){}}},generate:async({sessionID,prompt})=>{
      const e={sessionID,model,kind:'generate',messages:[{role:'user',content:[{type:'text',text:'private'}]},{role:'user',content:[{type:'text',text:prompt}]}],system:['old'],tools:{shell:{}}}
      hooks.generate(e)
      assert.equal(e.messages.length,1)
      assert.deepEqual(e.tools,{})
      e.request=new Request('https://chatgpt.com/backend-api/codex/responses',{method:'POST',
        body:JSON.stringify({model:model.id,input:[{role:'user',content:[{type:'input_text',text:prompt}]}]})})
      await hooks['http.request'](e)
      const body=await e.request.json()
      assert.equal(body.input[0].content[1].audio_url,'data:audio/wav;base64,'+data)
      return {text:'Тест.'}
    }}
  })
  assert.equal((await methods.transcribe({session:'ses_a',audio:data})).text,'Тест.')
  assert.match((await methods.transcribe({session:'ses_a',audio:silence})).reason,/тишина/)
  cleanup()
})

const model = {id:'gpt-6.3-astra',providerID:'openai',package:'@opencode/ai/providers/openai/responses',settings:{baseURL:'https://chatgpt.com/backend-api/codex'}}
test('confirmation before frame is immediate and one-shot',async()=>{
  const q=queue()
  const text=q.stage('ses_A','YWJj')
  const waiting=q.confirm('ses_A',text)
  const e={kind:'primary',model,sessionID:'ses_A',frame:JSON.stringify({model:model.id,input:[{role:'user',content:text}]})}
  q.inject(e)
  assert.equal(await Promise.race([waiting,new Promise(r=>setTimeout(()=>r('late'),50))]),'')
  q.dispose()
})
test('before transport, protect current voice message even after restart',()=>{
  const q=queue()
  const text=q.stage('ses_A','YWJj','Тест, проверь код')
  const message={role:'user',metadata:{astraVoice:true},content:[{type:'text',text}]}
  const ctx={sessionID:'ses_A',model,messages:[message]}
  q.protect(ctx)
  const safe=ctx.messages[0].content[0].text
  assert.ok(!safe.includes('проверь код'))
  const e={kind:'primary',model,sessionID:'ses_A',frame:JSON.stringify({model:model.id,input:[{role:'user',content:safe}]})}
  q.inject(e)
  assert.match(e.frame,/input_audio/)
  q.dispose()
  ctx.messages=[{...message,content:[{type:'text',text}]}]
  q.protect(ctx)
  assert.ok(!JSON.stringify(ctx.messages).includes('проверь код'))
})
test('only supported audio route',()=>{
  assert.equal(check(model,true),'')
  assert.match(check(model,false),/WebSocket/)
  assert.match(check({...model,settings:{baseURL:'https://api.openai.com/v1'}},true),/api.openai.com/)
  assert.ok(check({...model,settings:{...model.settings,transport:'http'}},true))
})
test('session-bound, one use, exact payload, no history rewrite',async()=>{
  const q=queue()
  const id=q.stage('ses_A','YWJj','Проверь код.')
  assert.match(id,/00:00[\s\S]*Проверь код\.$/)
  assert.doesNotMatch(id,/astra-voice:|Если звука нет/)
  const frame=JSON.stringify({model:model.id,input:[{role:'user',content:[{type:'input_text',text:id}]}]})
  const event={kind:'primary',model,sessionID:'ses_B',frame}
  q.inject(event)
  assert.equal(JSON.parse(event.frame).input[0].content[0].text.includes('Проверь код.'),true)
  assert.equal(event.frame,frame)
  event.sessionID='ses_A'
  q.inject(event)
  assert.ok(!JSON.parse(event.frame).input[0].content[0].text.includes('Проверь код.'))
  assert.equal(JSON.parse(event.frame).input[0].content[1].audio_url,'data:audio/wav;base64,YWJj')
  assert.ok(await q.confirm('ses_B',id))
  assert.equal(await q.confirm('ses_A',id),'')
  assert.ok(await q.confirm('ses_A',id))
  event.frame=frame
  q.inject(event)
  assert.equal(event.frame,frame)
})
