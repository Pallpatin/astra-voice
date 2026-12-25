function strings(...keys) {
  return {type:'object',properties:Object.fromEntries(keys.map(k=>[k,{type:'string'}])),required:keys,additionalProperties:false}
}
export const VoiceRpc = {
  id:'astra-voice',
  methods:{
    check:{input:strings(),output:strings('reason')},
    chunk:{input:strings('id','index','data'),output:strings('id','reason')},
    release:{input:strings('id'),output:strings('reason')},
    prepare:{input:strings('session','audio','transcribe','folder','days'),output:strings('tag','reason')},
    discard:{input:strings('tag'),output:strings('reason')},
    archive:{input:strings('session','folder','days','audio'),output:strings('reason')},
    prune:{input:strings('folder','days'),output:strings('reason')},
    transcribe:{input:strings('session','audio'),output:strings('text','reason')},
    confirm:{input:strings('session','text'),output:strings('reason')},
    stage:{input:strings('session','audio','transcript'),output:strings('text','reason')}
  },events:{}
}
