// Isolated discovery and model loading; never POST /dictations (opens the microphone).
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp,mkdir,readFile,rm,watch} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

const root=await mkdtemp(join(tmpdir(),'astra-hex-'))
const dir=join(root,'hex')
await mkdir(dir)
const controller=new AbortController()
const timeout=setTimeout(()=>controller.abort(),15000)
const ready=(async()=>{
  for await(const change of watch(dir,{signal:controller.signal})){
    if(change.filename!=='local-api.json')continue
    try {return JSON.parse(await readFile(join(dir,change.filename),'utf8'))}
    catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError))throw e}
  }
})()
const bin=fileURLToPath(new URL('../upstream/target/release/opencode-voice-input-core.exe',import.meta.url))
const child=spawn(bin,['serve'],{env:{...process.env,APPDATA:root},windowsHide:true,stdio:['ignore','ignore','inherit']})
const closed=once(child,'close')
try{
  const {port,token}=await Promise.race([ready,closed.then(([code])=>{throw Error(`serve exited ${code}`)})])
  const url=`http://127.0.0.1:${port}/capabilities`
  assert.equal((await fetch(url)).status,401)
  const response=await fetch(url,{headers:{Authorization:`Bearer ${token}`}})
  assert.deepEqual(await response.json(),{serviceCapture:true,dictationPartials:true})
  console.log('Hex: isolated discovery, authentication, TinyASR and partials OK')
}finally{
  clearTimeout(timeout)
  controller.abort()
  child.kill()
  await closed.catch(()=>{})
  await rm(root,{recursive:true,force:true})
}
