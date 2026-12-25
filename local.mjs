import {execFile} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const core=fileURLToPath(new URL('./upstream/target/release/opencode-voice-input-core.exe',import.meta.url))

export function recognize(wav){
  return new Promise(resolve=>{
    const child=execFile(core,['transcribe'],{
      windowsHide:true,timeout:110000,maxBuffer:128*1024,encoding:'utf8'
    },(error,stdout)=>{
      if(error)return resolve({text:'',reason:'TinyASR недоступен. Проверьте сборку и русскую модель.'})
      const text=stdout.trim()
      resolve(text?{text,reason:''}:{text:'',reason:'TinyASR не распознал речь. Проверьте запись.'})
    })
    // On early exit (e.g. missing weights) the process callback reports the error.
    child.stdin?.on('error',()=>{}).end(wav)
  })
}
