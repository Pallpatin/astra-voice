import {randomUUID} from 'node:crypto'
import {VoiceRpc} from './rpc.mjs'

const astra = m => m?.providerID === 'openai' && m.id === 'gpt-6.3-astra'
export function check(m, ws) {
  if (!astra(m) || m.package !== '@opencode/ai/providers/openai/responses')
    return 'Требуется GPT-6.3 Astra через OpenAI Responses.'
  const url = m.settings?.baseURL?.replace(/\/$/,'')
  if (url === 'https://api.openai.com/v1')
    return 'Подключение api.openai.com не проверено для аудио. В режиме обмена токенами ChatGPT звук недоступен.'
  if (url !== 'https://chatgpt.com/backend-api/codex')
    return 'Адрес подключения не поддерживается для голосовых сообщений.'
  if (!ws || ![undefined,'auto','websocket'].includes(m.settings.transport))
    return 'Нужен WebSocket для OpenAI Responses.'
  return ''
}

export function queue() {
  const pending = new Map()
  const missing='Вставка звука в запрос не подтверждена. Проверьте чат и подключение WebSocket.'
  function remove(key) {
    const clip=pending.get(key)
    clearTimeout(clip?.timer)
    clip?.notify?.(clip.sent?'':missing)
    pending.delete(key)
  }
  return {
    stage(session,audio) {
      if (pending.size >= 8) throw Error('Очередь голосовых сообщений заполнена.')
      const key = `Голосовое сообщение [astra-voice:${randomUUID()}]. Если звука нет, сообщи об этом и ничего не выполняй.`
      const timer = setTimeout(()=>remove(key),90000).unref()
      pending.set(key,{session,audio,timer})
      return key
    },
    async confirm(session,key) {
      const clip=pending.get(key)
      if (!clip || clip.session!==session || clip.notify) return missing
      if (clip.sent) {remove(key);return ''}
      clearTimeout(clip.timer)
      clip.timer=setTimeout(()=>remove(key),10000)
      return new Promise(resolve=>{clip.notify=resolve})
    },
    inject(e) {
      if (!pending.size || e.kind !== 'primary' || !astra(e.model) || !e.frame.includes('[astra-voice:')) return
      const body = JSON.parse(e.frame)
      if (body.model !== e.model.id || !Array.isArray(body.input)) return
      const item = body.input.findLast(i=>i.role==='user')
      if (!item) return
      const parts = typeof item.content==='string' ? [{type:'input_text',text:item.content}] : item.content
      if (!Array.isArray(parts)) return
      for (const part of parts) {
        const clip = part.type==='input_text' && pending.get(part.text)
        if (!clip || clip.sent || clip.session !== e.sessionID) continue
        item.content=[...parts,{type:'input_audio',audio_url:`data:audio/wav;base64,${clip.audio}`}]
        e.frame=JSON.stringify(body)
        clip.audio=undefined
        clip.sent=true
        if (clip.notify) remove(part.text)
        break
      }
    },
    dispose(){for(const key of pending.keys()) remove(key)}
  }
}

export default {
  id:'astra-voice',
  async setup(ctx) {
    const q=queue()
    let hook
    try { hook=await ctx.session.hook('experimental.ws.send',e=>q.inject(e)) } catch {}
    async function reason() {
      const {data}=await ctx.model.list()
      return check(data.find(astra),typeof hook?.dispose==='function')
    }
    const rpc=await ctx.rpc.register(VoiceRpc,{
      check:async()=>({reason:await reason()}),
      confirm:async({session,text})=>({reason:await q.confirm(session,text)}),
      stage:async({session,audio})=>{
        const error=await reason()
        if (error) return {text:'',reason:error}
        if (!/^ses_[\w-]+$/.test(session) || audio.length>2000000 || audio.length<64 ||
            !audio.startsWith('UklG') || Buffer.from(audio.slice(0,16),'base64').toString('ascii',8,12)!=='WAVE')
          return {text:'',reason:'Некорректная запись WAV или сессия.'}
        return {text:q.stage(session,audio),reason:''}
      }
    })
    return ()=>{q.dispose();hook?.dispose();rpc.dispose()}
  }
}
