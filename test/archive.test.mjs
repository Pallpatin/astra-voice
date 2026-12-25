import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readFile,writeFile,readdir,utimes} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {archive,prune} from '../archive.mjs'

test('retention removes only old managed WAVs and keeps modified files',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'astra-test-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  const bytes=Buffer.alloc(3840044)
  bytes.write('RIFF');bytes.write('WAVE',8)
  const audio=bytes.toString('base64')
  const dir=join(folder,'Astra Voice')
  for(const days of ['7','30','90']){
    const now=Date.now()
    const old=await archive(folder,audio,'0',now-(Number(days)+2)*86400000)
    const changed=await archive(folder,audio,'0',now-(Number(days)+2)*86400000)
    const fresh=await archive(folder,audio,'0',now)
    await writeFile(join(dir,'mine.wav'),'private')
    await writeFile(changed,'new data')
    await utimes(old,new Date(0),new Date(0))
    await prune(folder,'0')
    assert.deepEqual(await readFile(old),bytes)
    await prune(folder,days)
    await assert.rejects(readFile(old),{code:'ENOENT'})
    assert.deepEqual(await readFile(fresh),bytes)
    assert.equal(await readFile(changed,'utf8'),'new data')
    assert.ok((await readdir(dir)).includes('mine.wav'))
  }
  await assert.rejects(archive('../outside',audio,'0'))
  await assert.rejects(prune(folder,'1'))
})
