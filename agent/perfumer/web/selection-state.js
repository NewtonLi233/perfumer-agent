/* The desktop server uses a new port on restart. Durable UI selection therefore
 * belongs to the profile, with localStorage retained only as an older-server fallback. */
(() => {
  let state={selectedSession:null,selectedResults:{},selectedResultViews:{},revision:0},loaded=false,available=false,viewsAvailable=false,loading=null;
  let intent=0,pending=null,writing=false,idle=Promise.resolve();
  const read=key=>{try{return localStorage.getItem(key);}catch{return null;}};
  const save=(key,value)=>{try{if(value===null)localStorage.removeItem(key);else localStorage.setItem(key,value);}catch{}};
  const copy=()=>({...state,selectedResults:{...state.selectedResults},selectedResultViews:structuredClone(state.selectedResultViews)});
  const valid=value=>value&&Number.isSafeInteger(value.revision)&&Object.hasOwn(value,'selectedSession')&&value.selectedResults&&typeof value.selectedResults==='object';
  function merge(older,newer){const merged={...older,...newer};for(const field of ['selectedResults','selectedResultViews'])if(older?.[field]||newer?.[field])merged[field]={...older?.[field],...newer?.[field]};return merged;}
  async function load(){
    if(loaded)return copy();if(loading)return loading;
    const started=intent;
    loading=(async()=>{
      try{
        const response=await fetch('/api/ui-state');if(!response.ok)throw new Error('Selection state unavailable');
        const saved=await response.json();if(!valid(saved))throw new Error('Unsupported selection state');
        available=true;viewsAvailable=!!saved.selectedResultViews&&typeof saved.selectedResultViews==='object';
        if(intent===started)state={selectedSession:saved.selectedSession,selectedResults:{...saved.selectedResults},selectedResultViews:{...saved.selectedResultViews},revision:saved.revision};
        else state={...state,selectedResults:{...saved.selectedResults,...state.selectedResults},selectedResultViews:{...saved.selectedResultViews,...state.selectedResultViews},revision:saved.revision};
      }catch{if(intent===started)state.selectedSession=read('perfumer.session');}
      loaded=true;loading=null;if(pending)void flush();return copy();
    })();return loading;
  }
  async function flush(){
    if(writing)return idle;
    if(!loaded){await load();if(writing)return idle;}
    if(!available||!pending)return;
    writing=true;
    idle=(async()=>{
      let conflicts=0;
      while(pending){
        const patch=pending;pending=null;
        try{
          const supported={...patch};if(!viewsAvailable)delete supported.selectedResultViews;
          if(!Object.keys(supported).length)continue;
          const response=await fetch('/api/ui-state',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...supported,expected_revision:state.revision}),keepalive:true});
          const reply=await response.json();const saved=reply.state||reply;
          if(response.status===409&&valid(saved)){
            state.revision=saved.revision;pending=merge(patch,pending);if(++conflicts<5)continue;break;
          }
          if(!response.ok||!valid(saved))throw new Error('Selection was not saved');
          state.revision=saved.revision;conflicts=0;
          // Acknowledgements update only the server revision, never the UI intent.
        }catch{const newer=!!pending;pending=merge(patch,pending);if(newer&&++conflicts<5)continue;break;}
      }
    })().finally(()=>{writing=false;});return idle;
  }
  function queue(patch){pending=merge(pending,patch);void flush();}
  function setSession(id,persist=true){intent++;state.selectedSession=id||null;save('perfumer.session',id||null);if(persist)queue({selectedSession:id||null});}
  function setResult(session,id,persist=true){if(!session)return;intent++;state.selectedResults[session]=id;save('perfumer.result.'+session,id);if(persist)queue({selectedResults:{[session]:id}});}
  function setResultView(session,view,persist=true){if(!session)return;intent++;const value={pane:view.pane,selections:{...view.selections}};state.selectedResultViews[session]=value;save('perfumer.result-view.'+session,JSON.stringify(value));if(persist&&(!loaded||viewsAvailable))queue({selectedResultViews:{[session]:value}});}
  function resultView(session){if(Object.hasOwn(state.selectedResultViews,session))return structuredClone(state.selectedResultViews[session]);try{return JSON.parse(read('perfumer.result-view.'+session));}catch{return null;}}
  function forget(session){intent++;delete state.selectedResults[session];delete state.selectedResultViews[session];save('perfumer.result.'+session,null);save('perfumer.result-view.'+session,null);const patch={selectedResults:{[session]:null},selectedResultViews:{[session]:null}};if(state.selectedSession===session){state.selectedSession=null;save('perfumer.session',null);patch.selectedSession=null;}queue(patch);}
  const result=session=>state.selectedResults[session]??read('perfumer.result.'+session);
  window.PerfumerSelection={load,setSession,setResult,setResultView,forget,result,resultView,flush,get state(){return copy();}};
})();
