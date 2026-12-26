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
    assert.equal((await loading).reason,'')
    assert.equal(commands.length,0)
    const started=api.liveStart()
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
  const start=api.liveStart()
  const next=commands.at(-1).id
  assert.notEqual(id,next)
  emit('started',next)
  await start
  emit('final',id,{text:'старое'})
  emit('final',next,{text:'лимит',limit:true})
  assert.deepEqual(await api.livePoll({id:next}),{state:'final',text:'лимит',limit:'yes',reason:''})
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
