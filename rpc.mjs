function strings(...keys) {
  return {type:'object',properties:Object.fromEntries(keys.map(k=>[k,{type:'string'}])),required:keys,additionalProperties:false}
}
export const VoiceRpc = {
  id:'astra-voice',
  methods:{
    check:{input:strings(),output:strings('reason')},
    confirm:{input:strings('session','text'),output:strings('reason')},
    stage:{input:strings('session','audio'),output:strings('text','reason')}
  },events:{}
}
