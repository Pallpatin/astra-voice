import {createHash,randomUUID} from 'node:crypto'
import {lstat,mkdir,readFile,readdir,unlink,writeFile} from 'node:fs/promises'
import {isAbsolute,join} from 'node:path'

const digest=bytes=>createHash('sha256').update(bytes).digest('hex').slice(0,20)
const owned=/^astra-(\d{13})-[a-f0-9-]{36}-([a-f0-9]{20})\.wav$/

async function target(folder,days,create){
  if(!['0','7','30','90'].includes(days) || !isAbsolute(folder) || /^[\\/]{2}/.test(folder) ||
      (process.platform==='win32' && !/^[a-z]:[\\/]/i.test(folder))) throw Error('Invalid settings')
  const dir=join(folder,'Astra Voice')
  if(create) await mkdir(dir,{recursive:true,mode:0o700})
  const stat=await lstat(dir)
  if(!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Invalid archive directory')
  return dir
}

export async function prune(folder,days){
  if(days==='0')return
  let dir
  try{dir=await target(folder,days,false)}catch(e){if(e.code==='ENOENT')return;throw e}
  const cutoff=Date.now()-Number(days)*86400000
  for(const entry of await readdir(dir,{withFileTypes:true})){
    const match=owned.exec(entry.name)
    if(!entry.isFile() || !match || Number(match[1])>=cutoff) continue
    const path=join(dir,entry.name)
    try{
      const info=await lstat(path)
      if(!info.isFile() || info.mtimeMs>=cutoff || info.size>3840044) continue
      if(digest(await readFile(path))===match[2]) await unlink(path)
    }catch(e){if(e.code!=='ENOENT')throw e}
  }
}

export async function archive(folder,audio,days,now=Date.now()){
  const dir=await target(folder,days,true)
  const bytes=Buffer.from(audio,'base64')
  const path=join(dir,`astra-${now}-${randomUUID()}-${digest(bytes)}.wav`)
  await writeFile(path,bytes,{flag:'wx',mode:0o600})
  return path
}
