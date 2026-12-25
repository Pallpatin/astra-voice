import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import plugin from '../server.mjs'

async function setup(t,implementation=plugin){
  const hooks={}
  let rpc,contract
  const model={providerID:'openai',id:'gpt-6.3-astra',package:'@opencode/ai/providers/openai/responses',settings:{baseURL:'https://chatgpt.com/backend-api/codex'}}
  const dispose=await implementation.setup({
    model:{list:async()=>({data:[model]})},
    rpc:{register:async(spec,m)=>{contract=spec;rpc=m;return {dispose(){}}}},
    session:{hook:async(k,f)=>{hooks[k]=f;return {dispose(){}}},generate:async({sessionID,prompt})=>{
      const e={sessionID,model,kind:'generate',messages:[{role:'user',content:[{type:'text',text:prompt}]}]}
      hooks.generate(e)
      e.frame=JSON.stringify({model:model.id,input:[{role:'user',content:prompt}]})
      hooks['experimental.ws.send'](e)
      return {text:'Голосовая часть'}
    }}
  })
  t.after(dispose)
  const wav=Buffer.alloc(100,10)
  wav.write('RIFF');wav.write('WAVE',8)
  const audio=wav.toString('base64')
  const prepare=(session,source=audio)=>rpc.prepare({session,audio:source,transcribe:'yes',folder:'',days:'0'})
  return {model,hooks,prepare,audio,rpc,contract,dispose}
}
test('another instance can claim a recording for the same session once',async t=>{
  const a=await setup(t),b=await setup(t,(await import('../server.mjs?other-location')).default)
  const {tag}=await a.prepare('ses_a')
  const send=async instance=>{
    const e={sessionID:'ses_a',prompt:{text:tag,files:[{name:'capture.png'}]}}
    await instance.hooks.prompt(e)
    return e
  }
  const e=await send(b)
  assert.equal(e.metadata?.astraVoice,true)
  assert.equal(e.prompt.files[0].name,'capture.png')
  assert.ok(!(await send(a)).metadata?.astraVoice)
})
test('two-minute WAV is accepted for mixed and standalone messages',async t=>{
  const {prepare,rpc,hooks}=await setup(t)
  const wav=Buffer.alloc(3840044)
  wav.write('RIFF');wav.write('WAVE',8)
  const audio=wav.toString('base64')
  const {tag,reason}=await prepare('ses_a',audio)
  assert.ok(tag,reason)
  const e={sessionID:'ses_a',prompt:{text:tag}}
  await hooks.prompt(e)
  assert.match(e.prompt.text,/02:00/)
  assert.match((await rpc.stage({session:'ses_a',audio,transcript:''})).text,/02:00/)
})
test('claims in another location free all eight pending slots',async t=>{
  const a=await setup(t),b=await setup(t,(await import('../server.mjs?consumer')).default)
  for(let i=0;i<9;i++){
    const {tag,reason}=await a.prepare('ses_a')
    assert.ok(tag,reason)
    await b.rpc.discard({tag})
  }
})
test('a chunked 120-second WAV keeps all bytes across transcription, staging, archiving and prepare',async t=>{
  const {prepare,rpc,hooks,model,contract}=await setup(t)
  assert.deepEqual(contract.methods.chunk?.input.required,['id','index','data'])
  assert.deepEqual(contract.methods.release?.output.required,['reason'])
  const wav=Buffer.alloc(3840044,17)
  wav.write('RIFF',0);wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8)
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22)
  wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28)
  wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34)
  wav.write('data',36);wav.writeUInt32LE(wav.length-44,40)
  const encoded=wav.toString('base64')
  let id=''
  for(let offset=0;offset<encoded.length;offset+=65536){
    const result=await rpc.chunk({id,index:String(offset/65536),data:encoded.slice(offset,offset+65536)})
    assert.equal(result.reason,'')
    if(id)assert.equal(result.id,id)
    id=result.id
  }
  assert.match(id,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
  const session='ses_a',audio=`upload:${id}`
  assert.deepEqual(await rpc.transcribe({session,audio}),{text:'Голосовая часть',reason:''})
  const {text,reason}=await rpc.stage({session,audio,transcript:''})
  assert.equal(reason,'')
  assert.match(text,/02:00/)
  const frame={sessionID:session,model,kind:'primary',frame:JSON.stringify({model:model.id,input:[{role:'user',content:text}]})}
  hooks['experimental.ws.send'](frame)
  assert.ok(JSON.parse(frame.frame).input[0].content.some(part=>part.audio_url===`data:audio/wav;base64,${encoded}`))
  const folder=await mkdtemp(join(tmpdir(),'astra-chunk-test-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  assert.deepEqual(await rpc.archive({session,folder,days:'0',audio}),{reason:''})
  const dir=join(folder,'Astra Voice')
  const [file]=await readdir(dir)
  assert.ok((await readFile(join(dir,file))).equals(wav))
  const pending=await prepare(session,audio)
  assert.ok(pending.tag,pending.reason)
  await rpc.discard({tag:pending.tag})
  assert.deepEqual(await rpc.release({id}),{reason:''})
  assert.ok((await rpc.stage({session,audio,transcript:''})).reason)
})
test('chunk rejects malformed data, gaps, foreign IDs and overflow without losing accepted chunks',async t=>{
  const {rpc}=await setup(t)
  for(const [index,data] of [['1','AAAA'],['00','AAAA'],['0','AAA'],['0','AA*A'],['0','AAAA\n'],['0','AAAA'.repeat(16385)]]){
    const rejected=await rpc.chunk({id:'',index,data})
    assert.equal(rejected.id,'')
    assert.ok(rejected.reason)
  }
  assert.ok((await rpc.chunk({id:'missing',index:'1',data:'AAAA'})).reason)
  const data='A'.repeat(65536)
  const {id}=await rpc.chunk({id:'',index:'0',data})
  assert.ok(id)
  assert.ok((await rpc.chunk({id,index:'2',data})).reason)
  assert.ok((await rpc.chunk({id,index:'0',data})).reason)
  for(let i=1;i<78;i++)assert.equal((await rpc.chunk({id,index:String(i),data})).reason,'')
  assert.ok((await rpc.chunk({id,index:'78',data})).reason)
  assert.equal((await rpc.chunk({id,index:'78',data:'A'.repeat(8252)})).reason,'')
  assert.ok((await rpc.chunk({id,index:'79',data:'AAAA'})).reason)
})
test('upload slots are bounded, isolated, released, expired and cleared on dispose',async t=>{
  const a=await setup(t),b=await setup(t)
  t.mock.timers.enable({apis:['setTimeout']})
  const start=()=>a.rpc.chunk({id:'',index:'0',data:a.audio})
  const ids=[]
  for(let i=0;i<8;i++){
    const result=await start()
    assert.equal(result.reason,'')
    ids.push(result.id)
  }
  assert.ok((await start()).reason)
  assert.ok((await b.prepare('ses_a',`upload:${ids[0]}`)).reason)
  await a.rpc.release({id:ids[0]})
  assert.equal((await start()).reason,'')
  t.mock.timers.tick(300000)
  assert.ok((await a.prepare('ses_a',`upload:${ids[1]}`)).reason)
  const {id,reason}=await start()
  assert.equal(reason,'')
  await a.dispose()
  assert.ok((await a.rpc.stage({session:'ses_a',audio:`upload:${id}`,transcript:''})).reason)
  assert.ok((await start()).reason)
})
for(const session of ['ses_a',''])test(`native composer preserves text, screenshot and WAV: ${session||'draft'}`,async t=>{
  const {hooks,model,prepare,audio}=await setup(t)
  const {tag}=await prepare(session)
  assert.equal(tag.replace(/[\ufe00-\ufe0f]/g,''),'🎙')
  const files=[{name:'screen.png',uri:'data:image/png;base64,AA=='}]
  const e={sessionID:'ses_a',model,prompt:{text:`Смотри сюда\n${tag}`,files}}
  await hooks.prompt(e)
  assert.equal(e.prompt.files,files)
  assert.ok(e.prompt.text.startsWith('Смотри сюда'))
  assert.match(e.prompt.text,/Голосовая часть/)
  assert.ok(!e.prompt.text.includes(tag))
  const image={type:'media',media:{mediaType:'image/png'}}
  e.messages=[{role:'user',metadata:e.metadata,content:[{type:'text',text:e.prompt.text},image]}]
  hooks.context(e)
  const parts=e.messages[0].content
  assert.ok(parts.includes(image))
  e.kind='primary'
  e.frame=JSON.stringify({model:model.id,input:[{role:'user',content:parts.map(p=>p===image?{type:'input_image',image_url:files[0].uri}:{type:'input_text',text:p.text})}]})
  hooks['experimental.ws.send'](e)
  const sent=JSON.parse(e.frame).input[0].content
  assert.ok(sent.some(p=>p.image_url===files[0].uri))
  assert.ok(sent.some(p=>p.audio_url===`data:audio/wav;base64,${audio}`))
  assert.ok(sent.some(p=>p.text?.includes('Смотри сюда')))
  assert.ok(!e.frame.includes('Голосовая часть'))
})
test('cancellation and another chat cannot claim a pending clip',async t=>{
  const {prepare,rpc,hooks}=await setup(t)
  const {tag}=await prepare('ses_a')
  const wrong={sessionID:'ses_b',prompt:{text:tag}}
  await hooks.prompt(wrong)
  assert.ok(!wrong.metadata?.astraVoice)
  await rpc.discard({tag})
  const cancelled={sessionID:'ses_a',prompt:{text:tag}}
  await hooks.prompt(cancelled)
  assert.ok(!cancelled.metadata?.astraVoice)
})
