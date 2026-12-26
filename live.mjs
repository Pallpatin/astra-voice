import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'

const unavailable='GigaAM недоступна. Проверьте CUDA или отключите потоковую диктовку в настройках Astra Voice.'
const missing='Запись GigaAM завершена или недоступна.'
const failure=reason=>({state:'error',text:'',limit:'no',reason})

export function launchWorker(args=[]){
  const script=fileURLToPath(new URL('./giga_worker.py',import.meta.url))
  return spawn('D:\\programms\\AstraGigaAM\\venv\\Scripts\\python.exe',
    ['-I','-u','-X','utf8',script,...args],
    {windowsHide:true,stdio:['pipe','pipe','ignore']})
}

// Each plugin instance has one private stdio channel. Never open a network
// listener or start capture when warming the model.
export function liveDictation(launch=launchWorker){
  let child,loading,active,idle,disposed=false
  function shutdown(){
    clearTimeout(idle)
    const old=child
    child=undefined
    loading?.resolve({reason:unavailable})
    loading=undefined
    clearTimeout(active?.timer)
    active?.opening?.resolve({id:'',reason:unavailable})
    active?.closing?.resolve(failure(unavailable))
    active=undefined
    old?.kill()
  }
  function standby(){
    clearTimeout(idle)
    idle=setTimeout(shutdown,180000).unref()
  }
  function wait(ms){
    let done
    const promise=new Promise(resolve=>{done=resolve})
    const timer=setTimeout(shutdown,ms)
    return {promise,resolve(value){clearTimeout(timer);done(value)}}
  }
  function send(cmd,id){
    try { child.stdin.write(JSON.stringify({cmd,id})+'\n') }
    catch { shutdown() }
  }
  function clear(){
    clearTimeout(active?.timer)
    active=undefined
    standby()
  }
  function heartbeat(){
    clearTimeout(active.timer)
    active.timer=setTimeout(shutdown,12000).unref()
  }
  function receive(msg){
    if(loading){
      if(msg.event!=='ready')return shutdown()
      loading.resolve({reason:''})
      loading=undefined
      standby()
      return
    }
    const a=active
    if(!a || msg.id!==a.id || a.final)return
    if(msg.event==='started' && a.opening){
      a.opening.resolve({id:a.id,reason:''})
      a.opening=undefined
      heartbeat()
    }else if(msg.event==='partial'){
      if(typeof msg.text==='string')a.text=msg.text
    }else if(['final','error','cancelled'].includes(msg.event)){
      const text=typeof msg.text==='string'?msg.text.trim():''
      const result=msg.event==='final'&&text?
        {state:'final',text,limit:msg.limit===true?'yes':'no',reason:''}:
        failure(msg.event==='error'?'Ошибка GigaAM. Проверьте микрофон и CUDA.':'Речь не распознана.')
      if(a.opening || a.closing){
        a.opening?.resolve({id:'',reason:result.reason||missing})
        a.closing?.resolve(result)
        clear()
      }else a.final=result
    }
  }
  function connect(proc){
    child=proc
    const lost=()=>{if(child===proc)shutdown()}
    proc.once('error',lost)
    proc.once('exit',lost)
    proc.stdin.on('error',lost)
    proc.stdout.on('error',lost)
    let buffer=''
    proc.stdout.setEncoding('utf8').on('data',data=>{
      if(child!==proc)return
      buffer+=data
      const lines=buffer.split('\n')
      buffer=lines.pop()
      if(buffer.length>256000)return lost()
      for(const line of lines){
        if(child!==proc)return
        if(!line.trim())continue
        try{receive(JSON.parse(line))}catch{lost()}
      }
    })
  }
  function read({id},stop){
    const a=active
    if(!a || id!==a.id || a.opening || a.closing)return failure(missing)
    if(a.final){clear();return a.final}
    if(stop){
      clearTimeout(a.timer)
      a.closing=wait(17000)
      send('stop',id)
      return a.closing.promise
    }
    heartbeat()
    send('ping',id)
    return {state:'recording',text:a.text,limit:'no',reason:''}
  }
  return {
    dispose(){disposed=true;shutdown()},
    async liveReady(){
      if(disposed)return {reason:unavailable}
      if(loading)return loading.promise
      if(active)return {reason:'Диктовка уже идёт в другом окне.'}
      if(child){standby();return {reason:''}}
      const pending=loading=wait(90000)
      try{connect(launch())}catch{shutdown()}
      return pending.promise
    },
    async liveStart(){
      if(!child || loading || active)return {id:'',reason:active?'Микрофон уже занят.':unavailable}
      clearTimeout(idle)
      const opening=wait(10000)
      active={id:randomUUID(),text:'',opening}
      send('start',active.id)
      return opening.promise
    },
    async livePoll(input){return read(input,false)},
    async liveStop(input){return read(input,true)},
    async liveCancel({id}){
      const a=active
      if(!a || a.id!==id)return {reason:''}
      if(a.final)clear()
      else if(a.opening || a.closing)shutdown()
      else{
        clearTimeout(a.timer)
        a.closing=wait(3000)
        send('cancel',id)
        await a.closing.promise
      }
      return {reason:''}
    }
  }
}
