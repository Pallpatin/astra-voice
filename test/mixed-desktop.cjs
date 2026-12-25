// Explicit opt-in local OpenCode smoke check. No microphone, no agent run.
const {execFileSync}=require('node:child_process')
const assert=require('node:assert/strict')
if(process.argv[2]!=='--smoke')process.exit(0)
const cli=process.env.LOCALAPPDATA+'/Programs/ai.opencode.desktop/opencode-cli.exe'
const directory=process.cwd()
const request=(method,path,body)=> {
  const raw=execFileSync(cli,['api',method,path,...(body?['--data',JSON.stringify(body)]:[])],{encoding:'utf8',timeout:30000})
  if(raw.trim())return JSON.parse(raw)
}
const long=process.argv.includes('--long')
const wav=Buffer.alloc(long?3840044:3244)
wav.write('RIFF....WAVEfmt ')
wav.writeInt32LE(wav.length-8,4)
wav.set([16,0,0,0,1,0,1,0,128,62,0,0,0,125,0,0,2,0,16,0,100,97,116,97],16)
wav.writeInt32LE(wav.length-44,40)
const image='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const title=`Astra Voice test ${Date.now()}`
request('get','/api/plugin?location%5Bdirectory%5D='+encodeURIComponent(directory.toLowerCase()))
const {data}=request('post','/api/session',{title,location:{directory},model:{id:'gpt-6.3-astra',providerID:'openai'}})
assert.equal(data.title,title)
assert.match(data.id,/^ses_\w+$/)
const rpc=(method,input)=>request('post',`/api/rpc/astra-voice/${method}?location%5Bdirectory%5D=`+encodeURIComponent(directory.toLowerCase()),{input}).output
let id=''
try{
  // Keep the command line below the Windows 32767-character limit.
  if(long)for(let pos=0;pos<wav.length;pos+=22500){
    const part=rpc('chunk',{id,index:String(pos/22500),data:wav.subarray(pos,pos+22500).toString('base64')})
    assert.ok(part.id,part.reason)
    id=part.id
  }
  const output=rpc('prepare',{session:data.id,audio:id?'upload:'+id:wav.toString('base64'),transcribe:'no',folder:'',days:'0'})
  assert.ok(output.tag,output.reason)
  const body={text:`Synthetic image\n${output.tag}`,files:[{uri:image,name:'probe.png'}],resume:false}
  const message=request('post',`/api/session/${data.id}/prompt`,body).data.payload
  const serialized=JSON.stringify(message)
  assert.equal(message.metadata.astraVoice,true)
  assert.equal(message.files[0].data,image.split(',')[1])
  assert.ok(!serialized.includes(output.tag))
  assert.match(serialized,/Голосовое сообщение/)
  if(long)assert.match(message.text,/02:00/)
  assert.match(serialized,/Synthetic image/)
  assert.match(serialized,/probe.png/)
  console.log('Desktop accepted voice metadata, text and exact PNG bytes')
}finally{
  try{if(id)rpc('release',{id})}finally{request('delete',`/api/session/${data.id}`)}
}
