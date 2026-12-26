import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {liveDictation} from '../live.mjs'

function fixture(t){
  const commands=[]
  const proc=Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true}
  })
  proc.stdin.on('data',d=>commands.push(JSON.parse(d)))
  const emit=(event,id,extra={})=>proc.stdout.write(JSON.stringify({event,id,...extra})+'\n')
  const api=liveDictation(()=>proc)
  t.after(()=>api.dispose())
  async function begin(){
    const loading=api.liveReady()
    emit('ready')
    const warm=await loading
    assert.equal(warm.reason,'')
    assert.equal(commands.length,0)
    const started=api.liveStart({id:warm.id})
    const {id}=commands.at(-1)
    emit('started',id)
    assert.equal((await started).id,id)
    return id
  }
  return {api,commands,emit,begin,proc}
}
test('warmup never records, partial updates replace each other, stop waits for final',async t=>{
  const {api,begin,emit,commands}=fixture(t)
  assert.ok((await api.liveStart()).reason)
  const id=await begin()
  assert.ok((await api.liveStart()).reason)
  emit('partial',id,{text:'При'})
  emit('partial',id,{text:'Привет'})
  emit('partial','foreign',{text:'чужое'})
  assert.equal((await api.livePoll({id})).text,'Привет')
  assert.equal(commands.at(-1).cmd,'ping')
  assert.ok((await api.livePoll({id:'foreign'})).reason)
  const result=api.liveStop({id})
  assert.equal(commands.at(-1).cmd,'stop')
  emit('final',id,{text:'Привет!'})
  assert.deepEqual(await result,{state:'final',text:'Привет!',limit:'no',reason:''})
  assert.ok((await api.livePoll({id})).reason)
})
test('cancel, stale callback and timeout final are isolated by recording',async t=>{
  const {api,begin,emit,commands}=fixture(t)
  const id=await begin()
  await api.liveCancel({id:'bad'})
  assert.equal(commands.at(-1).cmd,'start')
  const cancelling=api.liveCancel({id})
  assert.equal(commands.at(-1).cmd,'cancel')
  emit('cancelled',id)
  await cancelling
  const start=api.liveStart({id:(await api.liveReady()).id})
  const next=commands.at(-1).id
  assert.notEqual(id,next)
  emit('started',next)
  await start
  emit('final',id,{text:'старое'})
  emit('final',next,{text:'лимит',limit:true})
  assert.deepEqual(await api.livePoll({id:next}),{state:'final',text:'лимит',limit:'yes',reason:''})
  assert.equal((await api.liveStop({id:next})).text,'лимит')
  assert.ok((await api.liveStop({id:next})).reason)
})
test('opening can be cancelled by its reserved ID before the device responds',async t=>{
  const {api,emit,proc}=fixture(t)
  const warm=api.liveReady()
  emit('ready')
  const {id}=await warm
  assert.ok(id)
  const pending=api.liveStart({id})
  await api.liveCancel({id})
  assert.equal(proc.killed,true)
  assert.ok((await pending).reason)
})
test('lost worker cannot report a partial as a finished recording',async t=>{
  const {api,begin,emit,proc}=fixture(t)
  const id=await begin()
  emit('partial',id,{text:'часть'})
  const result=api.liveStop({id})
  proc.emit('exit',1)
  assert.ok((await result).reason)
  assert.ok((await api.livePoll({id})).reason)
})
test('parallel warmup and disposal never request a recording',async t=>{
  const {api,commands,proc}=fixture(t)
  const first=api.liveReady(),second=api.liveReady()
  api.dispose()
  for(const p of [first,second,api.liveReady(),api.liveStart()])assert.ok((await p).reason)
  assert.equal(proc.killed,true)
  assert.deepEqual(commands,[])
})
test('stream failure never leaks a trace or forwards an unfinished transcript',async t=>{
  const {api,begin,emit}=fixture(t)
  const id=await begin()
  emit('partial',id,{text:'личное'})
  emit('error',id,{reason:'private traceback'})
  const result=await api.livePoll({id})
  assert.equal(result.text,'')
  assert.ok(result.reason)
  assert.doesNotMatch(result.reason,/private/)
})
test('UTF-8 characters may cross pipe fragments',async t=>{
  const {api,begin,proc}=fixture(t)
  const id=await begin()
  const message=Buffer.from(JSON.stringify({event:'partial',id,text:'тест 🎙'})+'\n')
  for(const byte of message)proc.stdout.write(Buffer.from([byte]))
  assert.equal((await api.livePoll({id})).text,'тест 🎙')
})
