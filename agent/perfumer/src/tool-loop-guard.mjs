import {createHash} from 'node:crypto';

function canonical(value) {
  if(Array.isArray(value))return value.map(canonical);
  if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
  return value;
}
export function toolCallKey(name,args) {
  return name+':'+createHash('sha256').update(JSON.stringify(canonical(args??{}))).digest('hex');
}
function resultKey(result,isError) {
  // Content is the model-visible result. Runtime timing/job bookkeeping in
  // details must not make identical output appear to be new information.
  return createHash('sha256').update(JSON.stringify(canonical({isError:!!isError,content:result?.content??[]}))).digest('hex');
}

// What a search fails with does not depend on what was searched for: the same error after the query, limit or offset
// changed means the service, its key or the paging is the cause, and another query will not help.
const SEARCH_TOOLS=new Set(['search_materials_project','search_material_library','web_search']);

export function createToolLoopGuard({limit=3,errorLimit=4,language='en',onTrip=()=>{}}={}) {
  const results=new Map(),searchErrors=new Map();let failure=null,tinyReadPath=null,tinyReadCount=0;
  const sameError=(name,count)=>language==='zh'
    ? `工具 ${name} 更换参数后仍 ${count} 次返回同一错误，未取得进展，已停止本轮请求。请先按失败步骤中的原因处理，再重试。`
    : `Stopped this request because ${name} failed ${count} times with the same error although its arguments changed. Resolve the cause shown in the failed step before retrying.`;
  const reason=name=>language==='zh'
    ? `工具 ${name} 使用相同参数连续得到 ${limit} 次相同结果，未取得进展，已停止本轮请求。请根据已保存的错误或结果调整输入后重试。`
    : `Stopped this request because ${name} returned the same result ${limit} times with identical arguments and made no progress. Review the saved result or error and adjust the input before retrying.`;
  return {
    get failure(){return failure;},
    beforeToolCall(){return failure?{block:true,terminate:true,reason:failure.message}:undefined;},
    afterToolCall({toolCall,args,result,isError}){
      if(failure)return {isError:true,terminate:true,content:[{type:'text',text:failure.message}],details:{...result?.details,loop_guard:{code:failure.code}}};
      const tinyRead=toolCall.name==='read'&&!isError&&Number.isInteger(args?.limit)&&args.limit<=5&&
        typeof args?.path==='string'&&result?.details?.total_lines>100;
      tinyReadCount=tinyRead?(tinyReadPath===args.path?tinyReadCount+1:1):0;
      tinyReadPath=tinyRead?args.path:null;
      if(tinyReadCount>=12){
        failure=new Error(language==='zh'
          ?'已停止连续逐行读取大型文件的循环。已有结果已保留；请改为一次读取相关的 200–2000 行，或使用计算结果中的结构化摘要后继续。'
          :'Stopped repeated tiny reads of a large file. Saved results are preserved; read relevant sections in 200–2000 line batches or use the calculation summary before continuing.');
        failure.code='TOOL_READ_PAGINATION_GUARD';failure.phase='tool_execution';
        failure.tool_name='read';failure.repeat_count=tinyReadCount;onTrip(failure);
        return {isError:true,terminate:true,content:[...(result?.content??[]),{type:'text',text:failure.message}],
          details:{...result?.details,loop_guard:{code:failure.code,repeat_count:tinyReadCount}}};
      }
      const key=toolCallKey(toolCall.name,args),signature=resultKey(result,isError),previous=results.get(key);
      const count=previous?.signature===signature?previous.count+1:1;
      // A successful file edit can legitimately change the purpose of a later
      // read/inspection even if that particular read still has identical text.
      if(!isError&&['write','edit'].includes(toolCall.name)) {
        for(const [savedKey,item] of results)if(item.readOnly)results.delete(savedKey);
      }
      results.set(key,{signature,count,readOnly:['read','inspect_structure','search_material_library','search_materials_project','memory_search','web_search','fetch_web_page'].includes(toolCall.name)});
      const errorKey=isError&&SEARCH_TOOLS.has(toolCall.name)?toolCall.name+':'+signature:null;
      const failed=errorKey?(searchErrors.get(errorKey)??0)+1:0;
      if(errorKey)searchErrors.set(errorKey,failed);
      if(count<limit&&failed<errorLimit)return;
      const repeats=count>=limit?count:failed;
      failure=new Error(count>=limit?reason(toolCall.name):sameError(toolCall.name,failed));failure.code='TOOL_LOOP_GUARD';failure.phase='tool_execution';
      failure.tool_name=toolCall.name;failure.repeat_count=repeats;failure.call_key=key;
      onTrip(failure);
      return {isError:true,terminate:true,
        content:[...(result?.content??[]),{type:'text',text:failure.message}],
        details:{...result?.details,loop_guard:{code:failure.code,tool_name:toolCall.name,repeat_count:repeats,call_key:key}},
      };
    },
    shouldStopAfterTurn(){return !!failure;},
  };
}
