import {Type} from '@earendil-works/pi-ai';
import {readWorkspaceFile,writeWorkspaceFile} from './workspace-boundary.mjs';
const result=(text,details={})=>({content:[{type:'text',text}],details});

export function createWorkspaceFileTools(workspace) {
  return [{
    name:'read',label:'Read a conversation file',
    description:'Read a UTF-8 text file inside this conversation workspace. Host files and linked paths are refused. Optional offset and limit select lines; use 200–2000 line batches for long files, never repeated one-line scans. Prefer the structured calculation summary when available. Scientific file contents are authoritative only in the original file. Use inspect_structure for uploaded geometry.',
    parameters:Type.Object({path:Type.String(),offset:Type.Optional(Type.Integer({minimum:1})),limit:Type.Optional(Type.Integer({minimum:1,maximum:2000}))},{additionalProperties:false}),
    async execute(_id,{path,offset=1,limit=2000},signal) {
      signal?.throwIfAborted();
      if(!Number.isInteger(offset)||offset<1||!Number.isInteger(limit)||limit<1||limit>2000) throw new Error('Invalid line offset or limit.');
      const bytes=readWorkspaceFile(workspace,path),text=new TextDecoder('utf-8',{fatal:true}).decode(bytes),lines=text.split('\n');
      const selected=lines.slice(offset-1,offset-1+limit).join('\n');
      if(Buffer.byteLength(selected)>64*1024) throw new Error('Selected text exceeds 64 KiB. Reduce the line limit or inspect the structure directly.');
      return result(selected,{path,total_lines:lines.length,first_line:offset,last_line:Math.min(lines.length,offset+limit-1),partial:offset>1||offset+limit-1<lines.length});
    },
  },{
    name:'write',label:'Write a conversation file',
    description:'Write a UTF-8 text file inside this conversation workspace. Cannot access host files, linked paths, or internal calculation control files.',
    parameters:Type.Object({path:Type.String(),content:Type.String()},{additionalProperties:false}),
    async execute(_id,{path,content},signal) {signal?.throwIfAborted();if(typeof content!=='string') throw new Error('content must be text.');const saved=writeWorkspaceFile(workspace,path,content);return result(`Saved ${saved.path} (${saved.bytes} bytes).`,saved);},
  },{
    name:'edit',label:'Edit a conversation file',
    description:'Apply unique, nonoverlapping exact text replacements to a UTF-8 file inside this conversation workspace. Matches are against the original file.',
    parameters:Type.Object({path:Type.String(),edits:Type.Array(Type.Object({oldText:Type.String({minLength:1}),newText:Type.String()},{additionalProperties:false}),{minItems:1,maxItems:100})},{additionalProperties:false}),
    async execute(_id,{path,edits,oldText,newText},signal) {
      signal?.throwIfAborted();
      const changes=edits??[{oldText,newText}];
      if(!Array.isArray(changes)||!changes.length||changes.length>100) throw new Error('Provide 1-100 exact replacements.');
      const original=new TextDecoder('utf-8',{fatal:true}).decode(readWorkspaceFile(workspace,path));
      const spans=changes.map(change=>{
        if(typeof change?.oldText!=='string'||!change.oldText||typeof change.newText!=='string') throw new Error('Each edit needs nonempty oldText and string newText.');
        const start=original.indexOf(change.oldText);
        if(start<0||original.indexOf(change.oldText,start+1)!==-1) throw new Error('Each oldText must match exactly once.');
        return {...change,start,end:start+change.oldText.length};
      }).sort((a,b)=>a.start-b.start);
      if(spans.some((span,index)=>index>0&&span.start<spans[index-1].end)) throw new Error('Edits overlap.');
      let output=original;
      for(const span of spans.reverse()) output=output.slice(0,span.start)+span.newText+output.slice(span.end);
      const saved=writeWorkspaceFile(workspace,path,output);return result(`Edited ${saved.path}.`,saved);
    },
  }];
}
