import assert from 'node:assert/strict'
import plugin from '../server.mjs'
let input=''
for await(const chunk of process.stdin)input+=chunk
const pcm=Buffer.from(input.trim(),'base64')
assert.ok(pcm.length>16000)
const wav=Buffer.alloc(44+(process.env.ASTRA_LONG_TEST==='1'?120*32000:pcm.length+16000))
wav.write('RIFF')
wav.writeUInt32LE(wav.length-8,4)
wav.write('WAVEfmt ',8)
wav.writeUInt32LE(16,16)
wav.writeUInt16LE(1,20)
wav.writeUInt16LE(1,22)
wav.writeUInt32LE(16000,24)
wav.writeUInt32LE(32000,28)
wav.writeUInt16LE(2,32)
wav.writeUInt16LE(16,34)
wav.write('data',36)
wav.writeUInt32LE(wav.length-44,40)
pcm.copy(wav,44)
let rpc
const stop=await plugin.setup({
  session:{hook:async()=>({dispose(){}})},
  rpc:{register:async(_,methods)=>{rpc=methods;return {dispose(){}}}}
})
try {
  let id=''
  for(let i=0;i<wav.length;i+=22500){
    const reply=await rpc.chunk({id,index:String(i/22500),data:wav.subarray(i,i+22500).toString('base64')})
    assert.equal(reply.reason,'')
    id=reply.id
  }
  const result=await rpc.local({audio:`upload:${id}`})
  assert.equal(result.reason,'')
  console.log(result.text)
  assert.match(result.text,/проверка/i)
  await rpc.release({id})
} finally {stop()}
