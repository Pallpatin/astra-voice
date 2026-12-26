import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

// Invoke only the native Send button belonging to the focused, unchanged editor.
// No coordinates, foreground switching, clipboard access or simulated keystrokes.
const submitScript=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient
$editor=[System.Windows.Automation.AutomationElement]::FocusedElement
$expected=$env:ASTRA_EXPECTED
if(!$expected -or !$editor -or (Get-Process -Id $editor.Current.ProcessId).ProcessName -ne 'opencode-desktop'){exit 2}
$pattern=$editor.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
if(!$pattern.Current.Value.Equals($expected,[StringComparison]::Ordinal)){exit 2}
$node=$editor
$walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker
$buttons=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button)
for($i=0;$i -lt 12;$i++){
  $node=$walker.GetParent($node)
  if(!$node -or $node.Current.ProcessId -ne $editor.Current.ProcessId){exit 2}
  if($node.Current.Name -notin @('Промпт','Prompt')){continue}
  $send=@($node.FindAll([System.Windows.Automation.TreeScope]::Descendants,$buttons) | Where-Object {
    $_.Current.Name -in @('Отправить','Отправить сообщение','Send','Send message') -and $_.Current.IsEnabled -and !$_.Current.IsOffscreen
  })
  if($send.Count -ne 1){continue}
  $action=$send[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
  if(!$editor.Current.HasKeyboardFocus -or !$pattern.Current.Value.Equals($expected,[StringComparison]::Ordinal)){exit 2}
  $action.Invoke()
  exit 0
}
exit 2`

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
  const tabs=ctx.GetService("Tabs")
  const server=ctx.GetService("Server")
  const toast=ctx.GetService("Toast")
  const auto=ctx.GetService("Store").Value("automatic",false)
  const streaming=ctx.GetService("Store").Value("streaming",true)
  const formatMode=ctx.GetService("Store").Value("format","auto")
  const formats=["auto","audio","text"] as const
  const formatLabels=["Формат: авто","Голос","Текст"]
  function formatIndex(){return Math.max(0,formats.findIndex(mode=>mode===formatMode.Get()))}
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
        toggleRow("streaming","Потоковая диктовка GigaAM (GPU)","Только для формата «Текст». Выключите, чтобы использовать TinyASR.",streaming),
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
  const maxSeconds=120 // WAV capture for voice messages and TinyASR
  const liveLimitMinutes=5
  let submitting=false
  composer.Submitted.Connect(e=>{
    if(submitting && (!e.sessionId || e.sessionId===session) && (!e.directory || e.directory===directory))reset()
  })
  const maxBytes=maxSeconds*32000
  let phase="idle", session="", directory="", generation=0, since=0
  let draft="", draftAgent:string|null=null
  let provider="", model="", variant:string|undefined
  let format:"audio"|"text"="audio"
  let editText=false
  let beforeUncertainInsertion:string|undefined
  function activeDraft(){
    return tabs.List().find(t=>t.active && t.kind==="draft")?.id
  }
  function activeTab(){return tabs.List().find(t=>t.active)?.id}
  let capture:AudioCaptureHandle|null=null
  let clip:Uint8Array|undefined
  let timer:TaskHandle|undefined
  type Live = {token:number,origin:string,tab:string|undefined,id:string,base:string,tail:string,empty:boolean,poll?:TaskHandle,edit?:Promise<number>}
  let live:Live|undefined
  let playing:object|null=null
  function set(value:string){phase=value;changed.Fire()}
  function stopPreview(){
    if(!playing) return
    playing=null
    changed.Fire()
    audio.Stop()
  }
  function reset(){
    submitting=false
    generation++
    if(timer!==undefined) task.cancel(timer)
    timer=undefined
    const stream=live
    live=undefined
    if(stream?.poll!==undefined)task.cancel(stream.poll)
    if(stream?.id)void cancelLive(stream,stream.id)
    capture?.Cancel()
    capture=null
    stopPreview()
    clip=undefined
    editText=false
    transcriptFailed=false
    beforeUncertainInsertion=undefined
    session=""
    draft=""
    set("idle")
  }
  function sameComposer(){
    const same=draft ? activeDraft()===draft && composer.Active() && !app.Route().sessionId &&
      composer.Agent()===draftAgent : session && composer.Active() && app.Route().sessionId===session
    return same && server.IsLocal() && directory===composer.Directory()
  }
  function valid(){
    const m=composer.Model()
    return sameComposer() && !!provider && !!model &&
      m?.providerId===provider && m.modelId===model && m.variant===variant
  }
  function fail(e:unknown){
    reset()
    toast.Error("Astra Voice",e instanceof Error?e.message:"Не удалось обработать запись.")
  }
  async function rpc(method:string,input:Record<string,string>){
    const timeout=method==="local"?120:method==="transcribe"||method==="liveReady"?100:method==="liveStop"?20:15
    const res=await server.RpcAsync("astra-voice",method,input,{directory,timeout})
    const out=res.json?.output
    if(!res.ok || !out) throw Error("Сервер Astra Voice недоступен. Проверьте подключение плагина.")
    if(out.reason) throw Error(out.reason)
    return out
  }
  async function cancelLive(stream:Live,id:string){
    try{await server.RpcAsync("astra-voice","liveCancel",{id},{directory:stream.origin,timeout:15})}catch{}
  }
  function unchangedLive(stream:Live){
    return composer.Text()===stream.base+stream.tail &&
      composer.IsEmpty()===(stream.empty && !stream.tail)
  }
  function sameLiveComposer(stream:Live){
    return sameComposer() && activeTab()===stream.tab && app.Route().kind!=="settings"
  }
  function liveLimitReached(){return Date.now()-since>=liveLimitMinutes*60000}
  function checkLive(stream:Live){
    if(!sameLiveComposer(stream) || !valid() || !unchangedLive(stream))
      throw Error("Чат, модель или черновик изменились. Диктовка остановлена.")
  }
  function replaceLiveTail(stream:Live,tail:string){
    if(tail===stream.tail)return
    if(composer.SetSelection(stream.base.length,stream.base.length+stream.tail.length)===false)
      throw Error("Не удалось выделить текст диктовки.")
    // Both selection and insertion are queued by the Desktop host. Composer.Text()
    // in this callback still refers to the previous frame.
    composer.InsertText(tail)
    stream.tail=tail
  }
  async function cancel(){
    const stream=live
    try{
      if(stream?.edit){
        // Stop capture immediately and prevent a pending final from submitting.
        // Check for user edits only after Desktop has applied our insertion.
        live=undefined
        set("stopping")
        if(stream.id)void cancelLive(stream,stream.id)
        await stream.edit
        if(stream.token!==generation)return
      }
      if(stream && sameLiveComposer(stream) && unchangedLive(stream))replaceLiveTail(stream,"")
    }catch{toast.Error("Astra Voice","Проверьте текст диктовки в исходном поле ввода.")}
    reset()
  }
  async function applyLive(stream:Live,result:{state?:string,text?:string,limit?:string},limited=false){
    checkLive(stream)
    if((result.state!=="final" && (result.state!=="recording" || phase!=="recording")) ||
      typeof result.text!=="string")
      throw Error("Некорректный ответ потоковой диктовки.")
    const text=result.text.trim()
    const tail=text?(stream.base?"\n":"")+text:""
    if(result.state==="final")set("stopping")
    if(tail!==stream.tail){
      replaceLiveTail(stream,tail)
      stream.edit=task.wait()
      await stream.edit
      stream.edit=undefined
      if(live!==stream || (result.state==="recording" && phase!=="recording"))return
      checkLive(stream)
    }
    if(result.state==="recording")return
    stream.id=""
    limited=limited || result.limit==="yes" || liveLimitReached()
    composer.Focus()
    if(auto.Get() && !limited && text){
      set("sending")
      await submitNative(stream.token,stream.base+stream.tail)
    }else{
      if(limited)toast.Info(`Достигнут предел ${liveLimitMinutes} минут`,"Проверьте текст в поле ввода.")
      reset()
    }
  }
  async function stopLive(stream:Live,limited=false){
    if(phase!=="recording")return
    set("stopping")
    if(stream.poll!==undefined)task.cancel(stream.poll)
    stream.poll=undefined
    try{
      const result=await rpc("liveStop",{id:stream.id})
      if(stream.edit)await stream.edit
      if(live===stream)await applyLive(stream,result,limited)
    }catch(e){if(live===stream)fail(e)}
  }
  function pollLive(stream:Live){
    stream.poll=task.delay(0.3,async()=>{
      stream.poll=undefined
      if(live!==stream || phase!=="recording")return
      try{
        checkLive(stream)
        if(liveLimitReached())return void stopLive(stream,true)
        const result=await rpc("livePoll",{id:stream.id})
        if(live!==stream || phase!=="recording")return
        await applyLive(stream,result)
        if(live===stream && phase==="recording")pollLive(stream)
      }catch(e){if(live===stream)fail(e)}
    })
  }
  async function openLive(stream:Live){
    live=stream
    try{
      checkLive(stream)
      const ready=await rpc("liveReady",{})
      if(stream.token!==generation)return
      checkLive(stream)
      if(typeof ready.id!=="string" || !ready.id)throw Error("Обновите плагин командой /reload.")
      stream.id=ready.id
      const {id}=await rpc("liveStart",{id:stream.id})
      if(stream.token!==generation)return
      if(id!==stream.id)throw Error("Не удалось открыть потоковую диктовку.")
      checkLive(stream)
      since=Date.now()
      set("recording")
      pollLive(stream)
      tick()
    }catch(e){
      if(live===stream){
        const detail=e instanceof Error?e.message:"Не удалось открыть потоковую диктовку."
        fail(Error(stream.id?detail:`${detail} Вы можете выбрать TinyASR в настройках Astra Voice.`))
      }
    }
  }
  async function submitNative(token:number,expected:string){
    composer.Focus()
    await task.wait()
    if(token!==generation || !valid() || composer.Text()!==expected)throw Error()
    submitting=true
    const action=await ctx.GetService("Process").RunAsync({
      program:"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      args:["-NoProfile","-NonInteractive","-WindowStyle","Hidden","-Command",submitScript],
      env:{ASTRA_EXPECTED:expected},timeout:8
    })
    if(token!==generation)return
    if(action.ok)await task.wait(0.35)
    if(token!==generation)return
    if(action.ok && valid() && composer.IsEmpty()){reset();return}
    throw Error()
  }
  async function sendText(data:string,token:number,initialText:string,hadDraft:boolean){
    let expected:string|undefined
    try{
      if(beforeUncertainInsertion!==undefined && beforeUncertainInsertion!==initialText)
        throw Error("Проверьте текст в черновике, прежде чем повторить отправку.")
      beforeUncertainInsertion=undefined
      set("transcribing")
      const {text}=await rpc("local",{audio:data})
      if(token!==generation)return
      if(!valid() || initialText!==composer.Text() || hadDraft!==!composer.IsEmpty())
        throw Error("Чат, модель или черновик изменились.")
      if(typeof text!=="string" || !text.trim())throw Error("Нет распознанного текста.")
      set("sending")
      if(composer.SetSelection(initialText.length,initialText.length)===false)throw Error()
      const addition=(initialText?"\n":"")+text.trim()
      expected=initialText+addition
      composer.InsertText(addition)
      if(editText){
        composer.Focus()
        await task.wait()
        if(token!==generation)return
        if(!valid()){reset();return}
        if(composer.Text()!==expected)throw Error("Проверьте текст в поле ввода.")
        reset()
        return
      }
      await submitNative(token,expected)
    }catch(e){
      if(token!==generation)return
      submitting=false
      if(expected){
        if(sameComposer() && composer.Text()===expected)composer.SetText(initialText)
        else beforeUncertainInsertion=initialText
      }
      set("review")
      toast.Error("Astra Voice",e instanceof Error && e.message?e.message:"Не удалось отправить текст. Запись можно прослушать или отправить ещё раз.")
    }
  }
  async function send(voiceOnly=false){
    if(phase!=="review" || !clip) return
    const token=generation
    const origin=directory
    let upload=""
    try {
      if(!valid()) throw Error("Чат или модель изменились.")
      stopPreview()
      const destination=save.Get()?archiveRoot():""
      const hadDraft=!composer.IsEmpty()
      const initialText=composer.Text()
      // 30,000 Base64 characters per RPC. Only the last packet needs padding.
      const packet=22500
      const bytes=clip
      let data:string
      if(bytes.length<=packet)data=encode(bytes)
      else{
        set("uploading")
        try{
          for(let offset=0;offset<bytes.length;offset+=packet){
            if(token!==generation)return
            if(!valid())throw Error()
            const part=encode(bytes.subarray(offset,offset+packet))
            const res=await rpc("chunk",{id:upload,index:String(offset/packet),data:part})
            if(!res.id || (upload && upload!==res.id))throw Error()
            upload=res.id
          }
          if(token!==generation)return
          if(!valid() || hadDraft!==!composer.IsEmpty() || initialText!==composer.Text())throw Error()
          data="upload:"+upload
        }catch{
          if(token===generation){
            set("review")
            toast.Error("Astra Voice","Передача прервана или черновик изменился. Запись можно прослушать и отправить повторно.")
          }
          return
        }
      }
      if(format==="text"){
        await sendText(data,token,initialText,hadDraft)
        return
      }
      // Only Desktop can submit the composer's native files and notes.
      if(!composer.IsEmpty()){
        const text=composer.Text().replace(/\n?(?:\[Astra Voice · (?:[A-Za-z0-9_-]{43}|[a-f0-9]{16})\]|🎙[\ufe00-\ufe0f]{64})$/,'')
        if(text!==composer.Text())composer.SetText(text)
        set("sending")
        let tag=""
        try{
          const result=await rpc("prepare",{session:draft?"":session,audio:data,
            transcribe:transcribe.Get()&&!voiceOnly?"yes":"no",folder:destination,days:days.Get()})
          tag=result.tag
          if(!tag || token!==generation || !valid())throw Error()
          if(composer.Text()!==text || composer.IsEmpty())throw Error()
          if(composer.SetSelection(text.length,text.length)===false)throw Error()
          composer.InsertText((text?"\n":"")+tag)
          const expected=text+(text?"\n":"")+tag
          await submitNative(token,expected)
        }catch{
          if(token!==generation)return
          submitting=false
          if(tag && valid()){
            const current=composer.Text()
            if(current.includes(tag))composer.SetText(current.replace("\n"+tag,"").replace(tag,""))
            void server.RpcAsync("astra-voice","discard",{tag},{directory:origin}).catch(()=>{})
          }
          set("review")
          toast.Error("Astra Voice","Не удалось отправить всё вместе. Проверьте вложения и повторите отправку записи.")
        }
        return
      }
      if(draft && !session){
        set("creating")
        try{
          const targetModel={providerID:provider,id:model,...(variant?{variant}:{})}
          const result=await server.RequestAsync("POST","/api/session",{
            location:{directory},model:targetModel,...(draftAgent?{agent:draftAgent}:{})
          },{server:"local",timeout:20})
          if(token!==generation) return
          const id=result.json?.data?.id
          if(!result.ok || typeof id!=="string" || !id.startsWith("ses_")) throw Error()
          session=id
        }catch{
          if(token!==generation) return
          set("review")
          toast.Error("Astra Voice","Не удалось создать чат. Запись сохранена в памяти, можно повторить отправку.")
          return
        }
        if(!valid()) throw Error("Вкладка, агент или модель изменились.")
      }
      // Direct generate/prompt use the persisted session model. The composer
      // can already show Astra while the last submitted model is still Sol.
      if(!draft){
        try{
          const target={providerID:provider,id:model,...(variant?{variant}:{})}
          const selected=await server.RequestAsync("POST",`/api/session/${session}/model`,{model:target},{directory})
          if(token!==generation)return
          if(!selected.ok || !valid())throw Error()
        }catch{
          if(token!==generation)return
          set("review")
          toast.Error("Astra Voice","Не удалось выбрать Astra для этого чата. Проверьте модель и повторите отправку.")
          return
        }
      }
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
      if(!composer.IsEmpty()){
        set("review")
        toast.Info("Черновик изменился","Нажмите «Отправить» ещё раз, чтобы добавить голос к черновику.")
        return
      }
      set("sending")
      let text:string
      try{
        text=(await rpc("stage",{session,audio:data,transcript})).text
        if(!text)throw Error()
      }catch{
        if(token===generation){
          set("review")
          toast.Error("Astra Voice","Не удалось подготовить сообщение. Запись можно прослушать или отправить ещё раз.")
        }
        return
      }
      if(token!==generation) return
      if(!valid() || !composer.IsEmpty()) throw Error("Чат, модель или черновик изменились.")
      const result=await server.RequestAsync("POST",`/api/session/${session}/prompt`,{text,metadata:{astraVoice:true}},{directory})
      if(token!==generation) return
      if(!result.ok) throw Error("Не удалось подтвердить отправку. Проверьте чат.")
      try{
        await rpc("confirm",{session,text})
        if(token!==generation) return
        if(destination && save.Get() && destination===archiveRoot() && valid()){
          await rpc("archive",{session,audio:data,folder:destination,days:days.Get()})
        }
      }catch(e){
        if(token===generation) toast.Error("Astra Voice",e instanceof Error?e.message:"Проверьте отправку в чате.")
      }
      if(token!==generation) return
      const sessionId=draft && valid()?session:""
      reset()
      if(sessionId && !tabs.Open({sessionId,server:"local",directory}))
        toast.Error("Astra Voice","Откройте отправленное сообщение в списке чатов.")
    } catch(e){if(token===generation) fail(e)}
    finally{
      if(upload)void server.RpcAsync("astra-voice","release",{id:upload},{directory:origin,timeout:10}).catch(()=>{})
    }
  }
  async function stop(limit=false){
    if(phase!=="recording" || !capture) return
    const token=generation
    set("stopping")
    try {
      limit=limit || !capture.Recording() || Date.now()-since>=maxSeconds*1000
      const bytes=await capture.StopAsync()
      if(token!==generation) return
      capture=null
      if(!valid() || bytes.length<=44) throw Error("Чат изменился или запись пустая.")
      clip=bytes
      const automatic=auto.Get() && !limit && bytes.length<maxBytes
      editText=format==="text" && !automatic
      set("review")
      if(limit)toast.Info("Запись остановлена",editText?"Проверьте текст в поле ввода.":bytes.length>=maxBytes?"Достигнут предел 2 минуты. Подтвердите отправку.":"Микрофон остановился. Проверьте запись перед отправкой.")
      if(automatic || editText) await send()
    } catch(e){if(token===generation) fail(e)}
  }
  function tick(){
    timer=task.delay(0.5,()=>{
      timer=undefined
      if(phase!=="recording") return
      if(live){
        // The text guard runs before and after each poll. This timer can run
        // in the same frame as a queued editor update.
        if(!sameLiveComposer(live) || !valid())return fail(Error("Чат или модель изменились. Диктовка остановлена."))
        if(liveLimitReached()){void stopLive(live,true);return}
        changed.Fire()
        tick()
        return
      }
      if(!valid()) return fail(Error("Чат или модель изменились. Запись отменена."))
      if(!capture?.Recording() || Date.now()-since>=maxSeconds*1000){void stop(true);return}
      changed.Fire()
      tick()
    })
  }
  async function toggle(props:ComposerPillProps){
    if(phase==="recording") return live?stopLive(live):stop()
    if(phase!=="idle") return
    const token=++generation
    session=props.sessionId
    directory=composer.Directory()
    const selected=composer.Model()
    provider=selected?.providerId||""
    model=selected?.modelId||""
    variant=selected?.variant
    if(!session){
      draft=activeDraft()||""
      draftAgent=composer.Agent()
    }
    set("opening")
    try {
      if(!directory || !valid()) throw Error("Выберите модель в локальном чате.")
      const editor={base:composer.Text(),empty:composer.IsEmpty(),tab:activeTab()}
      const route=await rpc("route",{provider,model,mode:formats[formatIndex()]})
      if(token!==generation) return
      if(!valid()) throw Error("Чат или модель изменились.")
      if(route.format!=="audio" && route.format!=="text") throw Error("Не удалось определить формат отправки.")
      format=route.format
      if(format==="text" && streaming.Get())return openLive({token,origin:directory,id:"",tail:"",...editor})
      const handle=await audio.StartCaptureAsync({format:"wav",sampleRate:16000,channels:1,maxSeconds})
      if(token!==generation){handle?.Cancel();return}
      if(!handle) throw Error("Нет доступа к микрофону.")
      capture=handle
      if(!valid()) throw Error("Чат или модель изменились.")
      since=Date.now()
      set("recording")
      tick()
    } catch(e){if(token===generation) fail(e)}
  }
  const controls:{id:string,label:()=>string,run:(p:ComposerPillProps)=>void}[]=[]
  function pill(id:string,label:()=>string,run:(p:ComposerPillProps)=>void){
    controls.push({id,label,run})
    ctx.AddComposerPill({id,show:props=>{
      changed.Version()
      if(draft || !props.sessionId || (session && session!==props.sessionId)) return null
      const text=label()
      return text?{label:text,title:text==="🎙"?"Начать запись":undefined,tone:phase==="recording"?"danger":undefined}:null
    },run})
  }
  pill("mic",()=>phase==="recording"?`■ Стоп ${Math.floor((Date.now()-since)/1000)} с`:
    phase==="idle"?"🎙":phase==="review"?"":phase==="uploading"?"Передача записи…":phase==="creating"?"Создание чата…":phase==="transcribing"?"Расшифровка…":phase==="sending"?"Отправка…":"Подготовка…",toggle)
  pill("mode",()=>phase==="idle"?(auto.Get()?"Автоотправка":"С подтверждением"):"",()=>{
    if(phase==="idle"){auto.Set(!auto.Get());changed.Fire()}
  })
  pill("format",()=>phase==="idle"?formatLabels[formatIndex()]:"",()=>{
    if(phase==="idle"){
      formatMode.Set(formats[(formatIndex()+1)%formats.length])
      changed.Fire()
    }
  })
  pill("play",()=>phase==="review"?(playing?"■ Остановить":"Прослушать"):"",async()=>{
    if(!clip || phase!=="review") return
    if(!valid()) return fail(Error("Чат или модель изменились."))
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
  pill("send",()=>phase==="review"?(editText?"Повторить":"Отправить"):"",()=>send())
  pill("voiceOnly",()=>phase==="review"&&transcriptFailed?"Только голос":"",()=>send(true))
  pill("cancel",()=>phase==="review"?"Удалить":phase==="recording"||phase==="opening"||phase==="uploading"||phase==="transcribing"||
    (phase==="stopping" && live)?"Отмена":"",cancel)
  ctx.AddSlot({id:"draft-voice",at:"new-session.composer.after",render:(view,props)=>{
    changed.Version()
    return ui.row({key:"draft-voice",gap:4,align:"center"},controls.flatMap(({id,label,run})=>{
      const text=label()
      if(!text)return []
        return [ui.button({key:id,text,size:"small",variant:"ghost",label:text==="🎙"?"Начать запись":text,
        disabled:id==="mic" && phase!=="idle" && phase!=="recording",
        onPress:view.Handler(()=>{
          if(!draft || activeDraft()===draft) return run({sessionId:"",directory:props.directory||""})
        })})]
    }))
  }})
  function navigation(){
    if(live ? !sameLiveComposer(live) :
      draft ? activeDraft()!==draft || app.Route().kind==="settings" : session && app.Route().sessionId!==session){
      if(phase==="sending") fail(Error("Чат изменился. Проверьте отправку в исходном чате."))
      else fail(Error("Чат изменился. Запись отменена."))
    }
  }
  app.RouteChanged.Connect(navigation)
  tabs.Changed.Connect(()=>{if(draft || live) navigation()})
  ctx.Disposing.Connect(()=>{task.cancel(initialCleanup);task.cancel(cleanupTimer);reset()})
})
