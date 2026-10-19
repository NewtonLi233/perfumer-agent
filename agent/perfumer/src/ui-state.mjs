import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {validateSessionId,isSessionDeleted} from './storage.mjs';

export const MAX_UI_SELECTIONS=500;
const MAX_STATE_BYTES=512*1024;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const own=(value,key)=>Object.prototype.hasOwnProperty.call(value,key);
const resultId=value=>typeof value==='string'&&value.length>0&&value.length<=512&&!/[\x00-\x1f\x7f]/.test(value);
const resultPanes=new Set(['p-band','p-struct','p-relax','p-motion','p-json']);
const resultView=value=>object(value)&&Object.keys(value).every(key=>['pane','selections'].includes(key))&&resultPanes.has(value.pane)&&object(value.selections)&&Object.entries(value.selections).every(([pane,id])=>resultPanes.has(pane)&&resultId(id));
const failure=(message,status=400,code='INVALID_UI_STATE')=>Object.assign(new Error(message),{status,code});
const initial=()=>({selectedSession:null,selectedResults:{},selectedResultViews:{},revision:0});

/** Profile-owned presentation state. IDs are opaque and never used to open result files. */
export class UIStateStore {
  constructor({dataRoot,sessionsRoot}) {
    this.sessionsRoot=sessionsRoot;
    this.file=path.join(dataRoot,'ui-state.json');
    this.state=initial();
    try {
      const stat=fs.lstatSync(this.file);
      if(stat.isSymbolicLink()||!stat.isFile())throw failure('Linked UI state is not supported.',400,'LINKED_UI_STATE');
      if(stat.size>MAX_STATE_BYTES)throw failure('UI state exceeds the permitted size.');
      const saved=JSON.parse(fs.readFileSync(this.file,'utf8'));
      if(!object(saved)||!Number.isSafeInteger(saved.revision)||saved.revision<0||!object(saved.selectedResults)
        ||Object.keys(saved.selectedResults).length>MAX_UI_SELECTIONS
        ||(saved.selectedResultViews!==undefined&&(!object(saved.selectedResultViews)||Object.keys(saved.selectedResultViews).length>MAX_UI_SELECTIONS)))throw failure('Invalid saved UI state.');
      this.state={selectedSession:saved.selectedSession??null,selectedResults:saved.selectedResults,selectedResultViews:saved.selectedResultViews||{},revision:saved.revision};
    }catch(error){
      // An invalid presentation file cannot prevent access to conversations. A
      // linked file must still fail closed rather than redirect future writes.
      if(error.code==='LINKED_UI_STATE')throw error;
      if(error.code!=='ENOENT')this.state=initial();
    }
  }

  available(id) {
    try {
      validateSessionId(id);
      if(isSessionDeleted(this.sessionsRoot,id))return false;
      const archived=path.join(this.sessionsRoot,'archive',`${id}.json`);
      if(fs.existsSync(archived))return false;
      const stat=fs.lstatSync(path.join(this.sessionsRoot,`${id}.json`));
      return stat.isFile()&&!stat.isSymbolicLink();
    }catch{return false;}
  }

  snapshot() {return {selectedSession:this.state.selectedSession,selectedResults:{...this.state.selectedResults},selectedResultViews:structuredClone(this.state.selectedResultViews),revision:this.state.revision};}

  commit(next) {
    if(this.state.revision>=Number.MAX_SAFE_INTEGER)throw failure('UI state revision exhausted.',409,'UI_STATE_REVISION_EXHAUSTED');
    const state={...next,revision:this.state.revision+1};
    const serialized=JSON.stringify(state);
    if(Buffer.byteLength(serialized)>MAX_STATE_BYTES)throw failure('UI state exceeds the permitted size.',413,'UI_STATE_SIZE_LIMIT');
    try {if(fs.lstatSync(this.file).isSymbolicLink())throw failure('Linked UI state is not supported.',400,'LINKED_UI_STATE');}
    catch(error){if(error.code!=='ENOENT')throw error;}
    fs.mkdirSync(path.dirname(this.file),{recursive:true});
    const temporary=this.file+'.'+randomUUID()+'.tmp';
    try {
      fs.writeFileSync(temporary,serialized,{encoding:'utf8',flag:'wx',mode:0o600});
      fs.renameSync(temporary,this.file);
      this.state=state;
    }finally{try{fs.unlinkSync(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}}
  }

  get() {
    const selectedResults=Object.fromEntries(Object.entries(this.state.selectedResults).filter(([id,value])=>resultId(value)&&this.available(id)));
    const selectedResultViews=Object.fromEntries(Object.entries(this.state.selectedResultViews).filter(([id,value])=>resultView(value)&&this.available(id)));
    const selectedSession=this.available(this.state.selectedSession)?this.state.selectedSession:null;
    if(selectedSession!==this.state.selectedSession||JSON.stringify(selectedResults)!==JSON.stringify(this.state.selectedResults)||JSON.stringify(selectedResultViews)!==JSON.stringify(this.state.selectedResultViews))
      this.commit({selectedSession,selectedResults,selectedResultViews});
    return this.snapshot();
  }

  update(patch) {
    const current=this.get();
    if(!object(patch)||Object.keys(patch).some(key=>!['expected_revision','selectedSession','selectedResults','selectedResultViews'].includes(key))
      ||!Number.isSafeInteger(patch.expected_revision)||patch.expected_revision<0
      ||(!own(patch,'selectedSession')&&!own(patch,'selectedResults')&&!own(patch,'selectedResultViews')))throw failure('UI state requires a revision and a selection patch.');
    if(patch.expected_revision!==current.revision)
      throw Object.assign(failure('UI state changed. Retry the selection with the current revision.',409,'UI_STATE_CONFLICT'),{state:current});
    const next={selectedSession:current.selectedSession,selectedResults:{...current.selectedResults},selectedResultViews:structuredClone(current.selectedResultViews)};
    const requireSession=id=>{
      validateSessionId(id);
      if(!this.available(id))throw failure('The selected conversation does not exist or is archived or deleted.',404,'UI_STATE_SESSION_UNAVAILABLE');
    };
    if(own(patch,'selectedSession')){
      if(patch.selectedSession!==null)requireSession(patch.selectedSession);
      next.selectedSession=patch.selectedSession;
    }
    if(own(patch,'selectedResults')){
      if(!object(patch.selectedResults)||Object.keys(patch.selectedResults).length>MAX_UI_SELECTIONS)throw failure('Too many UI result selections.');
      for(const [id,value] of Object.entries(patch.selectedResults)){
        validateSessionId(id);
        if(value===null){delete next.selectedResults[id];continue;}
        requireSession(id);
        if(!resultId(value))throw failure('A selected result ID must contain 1–512 characters without control characters.');
        Object.defineProperty(next.selectedResults,id,{value,enumerable:true,writable:true,configurable:true});
      }
      if(Object.keys(next.selectedResults).length>MAX_UI_SELECTIONS)throw failure('Too many UI result selections.');
    }
    if(own(patch,'selectedResultViews')){
      if(!object(patch.selectedResultViews)||Object.keys(patch.selectedResultViews).length>MAX_UI_SELECTIONS)throw failure('Too many UI result view selections.');
      for(const [id,value] of Object.entries(patch.selectedResultViews)){
        validateSessionId(id);
        if(value===null){delete next.selectedResultViews[id];continue;}
        requireSession(id);
        if(!resultView(value))throw failure('A result view requires a known pane and valid per-pane result IDs.');
        Object.defineProperty(next.selectedResultViews,id,{value:structuredClone(value),enumerable:true,writable:true,configurable:true});
      }
      if(Object.keys(next.selectedResultViews).length>MAX_UI_SELECTIONS)throw failure('Too many UI result view selections.');
    }
    // A successful intent consumes a revision even if its value is unchanged,
    // so an older concurrent request can never commit after this one.
    this.commit(next);
    return this.snapshot();
  }
}
