import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

function encode(bytes:Uint8Array) {
  const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  const chunks:string[]=[]
  let buf=""
  for(let i=0;i<bytes.length;i+=3){
    const n=(bytes[i]<<16)|((bytes[i+1]||0)<<8)|(bytes[i+2]||0)
    buf+=alphabet[n>>>18]+alphabet[(n>>>12)&63]+
      (i+1<bytes.length?alphabet[(n>>>6)&63]:"=")+(i+2<bytes.length?alphabet[n&63]:"=")
    if(buf.length>=8192){chunks.push(buf);buf=""}
  }
  return chunks.join("")+buf
}

export default plugin.defineWindow(ctx=>{
  const app=ctx.GetService("App")
  const audio=ctx.GetService("Audio")
  const composer=ctx.GetService("Composer")
  const server=ctx.GetService("Server")
  const toast=ctx.GetService("Toast")
  const auto=ctx.GetService("Store").Value("automatic",false)
  const transcribe=ctx.GetService("Store").Value("transcribe",true)
  const save=ctx.GetService("Store").Value("archive",false)
  const folder=ctx.GetService("Store").Value("folder","")
  const days=ctx.GetService("Store").Value("retention","0")
  const workspace=ctx.GetService("Workspace")
  const system=ctx.GetService("System")
  let transcriptFailed=false
  const changed=ctx.CreateSignal()
  function archiveRoot(){return folder.Get()||app.PluginDataDir()}
  async function cleanup(){
    if(!save.Get() || days.Get()==="0" || !server.IsLocal()) return
    try{
      const res=await server.RpcAsync("astra-voice","prune",{folder:archiveRoot(),days:days.Get()},{timeout:30})
      if(!res.ok || res.json?.output?.reason) toast.Error("Astra Voice","Не удалось очистить архив.")
    }catch{toast.Error("Astra Voice","Не удалось проверить архив.")}
  }
  function scheduleCleanup(){
    return task.delay(86400,()=>{void cleanup();cleanupTimer=scheduleCleanup()})
  }
  let cleanupTimer=scheduleCleanup()
  const initialCleanup=task.delay(10,()=>{void cleanup()})
  ctx.AddSettingsPage({
    id:"astra-voice",title:"Astra Voice",description:"Голосовые сообщения и локальные записи",
    render:view=>{
      changed.Version()
      function toggleRow(id:string,title:string,description:string,pref:StoreValue<boolean>){
        return ui.settingsRow({id,title,description},ui.switch({
          key:id,checked:pref.Get(),label:title,onChange:view.Handler(e=>{
            pref.Set(e.checked??!pref.Get())
            changed.Fire()
            if(id==="archive") void cleanup()
          })
        }))
      }
      return ui.settingsList({key:"voice-settings"},[
        toggleRow("automatic","Автоматическая отправка","Отправлять по нажатию «Стоп» без прослушивания.",auto),
        toggleRow("transcribe","Отображать расшифровку","Дополнительный запрос к Astra. Текст останется в истории чата.",transcribe),
        toggleRow("archive","Сохранять голосовые сообщения","Только отправленные WAV. Отключение не удалит старые файлы.",save),
        ui.settingsRow({id:"folder",title:"Папка архива",description:`${archiveRoot()}/Astra Voice`},
          ui.button({text:"Выбрать папку",onPress:view.Handler(async()=>{
            const selected=await workspace.PickDirectoryAsync({title:"Где создать папку Astra Voice?"})
            if(selected){folder.Set(selected);changed.Fire();void cleanup()}
          })})),
        ui.settingsRow({id:"retention",title:"Срок хранения",description:"Старые записи в выбранной папке удаляются при включённом архиве."},
          ui.select({value:days.Get(),options:[{label:"Бессрочно",value:"0"},...["7","30","90"].map(value=>({value,label:`${value} дней`}))],
            onChange:view.Handler(e=>{
              if(e.value && ["0","7","30","90"].includes(e.value)){
                days.Set(e.value);changed.Fire();void cleanup()
              }
            })})),
        ui.settingsRow({id:"open",title:"Открыть архив",description:"Папка появится после первой сохранённой записи."},
          ui.button({text:"Открыть",onPress:view.Handler(()=>system.Reveal(`${archiveRoot()}/Astra Voice`))}))
      ])
    }
  })
  let phase="idle", session="", directory="", generation=0, since=0
  let capture:AudioCaptureHandle|null=null
  let clip:Uint8Array|undefined
  let timer:TaskHandle|undefined
  let playing:object|null=null
  function set(value:string){phase=value;changed.Fire()}
  function stopPreview(){
    if(!playing) return
    playing=null
    changed.Fire()
    audio.Stop()
  }
  function reset(){
    generation++
    if(timer!==undefined) task.cancel(timer)
    timer=undefined
    capture?.Cancel()
    capture=null
    stopPreview()
    clip=undefined
    transcriptFailed=false
    session=""
    set("idle")
  }
  function valid(){
    const m=composer.Model()
    return session && app.Route().sessionId===session && server.IsLocal() &&
      directory===composer.Directory() && m?.providerId==="openai" && m.modelId==="gpt-6.3-astra"
  }
  function fail(e:unknown){
    reset()
    toast.Error("Astra Voice",e instanceof Error?e.message:"Не удалось обработать запись.")
  }
  async function rpc(method:string,input:Record<string,string>){
    const res=await server.RpcAsync("astra-voice",method,input,{directory,timeout:method==="transcribe"?100:15})
    const out=res.json?.output
    if(!res.ok || !out) throw Error("Сервер Astra Voice недоступен. Проверьте подключение плагина.")
    if(out.reason) throw Error(out.reason)
    return out
  }
  async function send(voiceOnly=false){
    if(phase!=="review" || !clip) return
    const token=generation
    try {
      if(!valid()) throw Error("Чат или модель изменились.")
      stopPreview()
      const destination=save.Get()?archiveRoot():""
      const data=encode(clip)
      let transcript=""
      if(transcribe.Get() && !voiceOnly){
        set("transcribing")
        try {
          const result=await rpc("transcribe",{session,audio:data})
          if(token!==generation) return
          const value=result.text
          if(typeof value!=="string" || !value.trim() || value.length>12000)
            throw Error("Нет текста")
          transcript=value.trim()
        }catch(e){
          if(token!==generation) return
          transcriptFailed=true
          set("review")
          toast.Error("Не удалось расшифровать речь",`${e instanceof Error?e.message:"Ошибка связи"}. Повторите отправку или выберите «Только голос».`)
          return
        }
      }
      if(!valid()) throw Error("Чат или модель изменились.")
      set("sending")
      const {text}=await rpc("stage",{session,audio:data,transcript})
      if(token!==generation) return
      if(!valid() || !text) throw Error("Не удалось подтвердить сессию.")
      const result=await server.RequestAsync("POST",`/api/session/${session}/prompt`,{text,metadata:{astraVoice:true}},{directory})
      if(token!==generation) return
      if(!result.ok) throw Error("Не удалось подтвердить отправку. Проверьте чат.")
      await rpc("confirm",{session,text})
      if(token!==generation) return
      if(destination && save.Get() && destination===archiveRoot() && valid()){
        await rpc("archive",{session,audio:data,folder:destination,days:days.Get()})
        if(token!==generation) return
      }
      reset()
    } catch(e){if(token===generation) fail(e)}
  }
  async function stop(limit=false){
    if(phase!=="recording" || !capture) return
    const token=generation
    set("stopping")
    try {
      limit=limit || !capture.Recording() || Date.now()-since>=45000
      const bytes=await capture.StopAsync()
      if(token!==generation) return
      capture=null
      if(!valid() || bytes.length<=44) throw Error("Чат изменился или запись пустая.")
      clip=bytes
      set("review")
      if(auto.Get() && !limit && bytes.length<1440000) await send()
    } catch(e){if(token===generation) fail(e)}
  }
  function tick(){
    timer=task.delay(0.5,()=>{
      timer=undefined
      if(phase!=="recording") return
      if(!valid()) return fail(Error("Чат или модель изменились. Запись отменена."))
      if(!capture?.Recording() || Date.now()-since>=45000){void stop(true);return}
      changed.Fire()
      tick()
    })
  }
  async function toggle(props:ComposerPillProps){
    if(phase==="recording") return stop()
    if(phase!=="idle") return
    const token=++generation
    session=props.sessionId
    directory=composer.Directory()
    set("opening")
    try {
      if(!valid()) throw Error("Откройте существующий локальный чат с GPT-6.3 Astra.")
      await rpc("check",{})
      if(token!==generation) return
      if(!valid()) throw Error("Чат или модель изменились.")
      const handle=await audio.StartCaptureAsync({format:"wav",sampleRate:16000,channels:1,maxSeconds:45})
      if(token!==generation){handle?.Cancel();return}
      if(!handle) throw Error("Нет доступа к микрофону.")
      capture=handle
      since=Date.now()
      set("recording")
      tick()
    } catch(e){if(token===generation) fail(e)}
  }
  function pill(id:string,label:()=>string,run:(p:ComposerPillProps)=>void){
    ctx.AddComposerPill({id,show:props=>{
      changed.Version()
      if(!props.sessionId || (session && session!==props.sessionId)) return null
      const text=label()
      return text?{label:text,tone:phase==="recording"?"danger":undefined}:null
    },run})
  }
  pill("mic",()=>phase==="recording"?`■ Стоп ${Math.floor((Date.now()-since)/1000)} с`:
    phase==="idle"?"🎙 Astra":phase==="review"?"":phase==="transcribing"?"Расшифровка…":phase==="sending"?"Отправка…":"Подготовка…",toggle)
  pill("mode",()=>phase==="idle"?(auto.Get()?"Автоотправка":"С подтверждением"):"",()=>{
    if(phase==="idle"){auto.Set(!auto.Get());changed.Fire()}
  })
  pill("play",()=>phase==="review"?(playing?"■ Остановить":"Прослушать"):"",async()=>{
    if(!clip || phase!=="review") return
    if(playing) return stopPreview()
    const preview={}
    playing=preview
    changed.Fire()
    try {
      const completed=await audio.PlayBytesAsync(clip,"audio/wav")
      if(playing===preview && !completed)
        toast.Error("Astra Voice","Проигрыватель прервал прослушивание. Запись можно прослушать повторно или отправить.")
    }catch(e){
      if(playing===preview){
        const detail=String(e instanceof Error?e.message:e).slice(0,160)
        toast.Error("Astra Voice",`Не удалось воспроизвести WAV: ${detail}`)
      }
    }finally{
      if(playing===preview){playing=null;changed.Fire()}
    }
  })
  pill("send",()=>phase==="review"?"Отправить":"",()=>send())
  pill("voiceOnly",()=>phase==="review"&&transcriptFailed?"Только голос":"",()=>send(true))
  pill("cancel",()=>phase==="review"?"Удалить":phase==="recording"||phase==="opening"||phase==="transcribing"?"Отмена":"",reset)
  app.RouteChanged.Connect(route=>{
    if(session && route.sessionId!==session){
      if(phase==="sending") fail(Error("Чат изменился. Проверьте отправку в исходном чате."))
      else fail(Error("Чат изменился. Запись отменена."))
    }
  })
  ctx.Disposing.Connect(()=>{task.cancel(initialCleanup);task.cancel(cleanupTimer);reset()})
})
