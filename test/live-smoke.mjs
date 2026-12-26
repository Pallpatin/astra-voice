// Only synthesized audio. Never launch a worker without an explicit WAV.
import {execFileSync} from 'node:child_process'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {liveDictation,launchWorker} from '../live.mjs'

const dir=await mkdtemp(join(tmpdir(),'astra-giga-'))
const path=join(dir,'synthetic.wav')
const phrase='Привет, проверка микрофона. Сейчас проверяем, как появляются слова в поле ввода. Один два три четыре пять.'
const encoded=Buffer.from(phrase).toString('base64')
const ps=`
  $ErrorActionPreference='Stop'
  Add-Type -AssemblyName System.Speech
  $s=New-Object System.Speech.Synthesis.SpeechSynthesizer
  $s.SelectVoice('Microsoft Irina Desktop')
  $pcm=New-Object System.IO.MemoryStream
  $s.SetOutputToAudioStream($pcm,[System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000,16,1))
  $s.Speak([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))
  $s.SetOutputToNull()
  [Convert]::ToBase64String($pcm.ToArray())
  $s.Dispose()
`
const events=[]
const api=liveDictation(()=>{
  const proc=launchWorker(['--wav',path])
  let buf=''
  proc.stdout.setEncoding('utf8').on('data',data=>{
    const lines=(buf+data).split('\n')
    buf=lines.pop()
    for(const l of lines){
      if(!l.trim())continue
      const event=JSON.parse(l)
      events.push(event)
      if(event.event==='error')console.error(event.reason)
    }
  })
  return proc
})
try{
  const pcm=Buffer.from(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{encoding:'utf8'}).trim(),'base64')
  const wav=Buffer.alloc(44+pcm.length+16000)
  wav.write('RIFF....WAVEfmt ')
  wav.writeInt32LE(wav.length-8,4)
  wav.set([16,0,0,0,1,0,1,0,128,62,0,0,0,125,0,0,2,0,16,0,100,97,116,97],16)
  wav.writeInt32LE(wav.length-44,40)
  pcm.copy(wav,44)
  await writeFile(path,wav)
  const start=Date.now()
  const ready=await api.liveReady()
  assert.equal(ready.reason,'')
  console.log('Warmup ms:',Date.now()-start)
  const {id,reason}=await api.liveStart({id:ready.id})
  assert.equal(reason,'')
  const until=Date.now()+45000
  let result
  do{
    await delay(200)
    result=await api.livePoll({id})
    assert.equal(result.reason,'')
    assert.ok(Date.now()<until,'no final event')
  }while(result.state!=='final')
  const partials=events.filter(e=>e.event==='partial'&&e.text)
  console.log('Partial events:',partials.length,'First:',partials[0]?.text,'Final:',result.text)
  assert.ok(partials.some(e=>e.text!==result.text))
  assert.match(result.text,/микрофон/i)
  assert.match(result.text,/слова/i)
} finally {
  api.dispose()
  await rm(dir,{recursive:true,force:true,maxRetries:4})
}
