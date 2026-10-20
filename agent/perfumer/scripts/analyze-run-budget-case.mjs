/** Read-only forensic report. Run on a frozen session copy, never replay it.
 * No prompts, credentials, file contents, raw arguments or raw results are emitted.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const [input,output]=process.argv.slice(2);
if(!input||!output)throw new Error('Usage: node analyze-run-budget-case.mjs frozen-session.json report.json');
const bytes=fs.readFileSync(input),session=JSON.parse(bytes);
const hash=value=>createHash('sha256').update(value).digest('hex');
const counter=values=>Object.fromEntries([...new Set(values)].map(value=>[value,values.filter(item=>item===value).length]));
const tok=usage=>['input','output','cacheRead','cacheWrite'].reduce((sum,key)=>sum+(Number(usage?.[key])||0),0);
const groups=new Map(),messageGroups=[];
for(const event of session.events||[]){
  if(!groups.has(event.run_id))groups.set(event.run_id,[]);
  groups.get(event.run_id).push(event);
}
for(const message of session.messages||[]){
  if(message.role==='user')messageGroups.push([]);
  messageGroups.at(-1)?.push(message);
}
if(groups.size!==messageGroups.length)throw new Error('Cannot unambiguously map messages to user-initiated runs.');
const runs=[...groups].map(([id,events],index)=>{
  const messages=messageGroups[index],assistants=messages.filter(message=>message.role==='assistant');
  const calls=events.filter(event=>event.type==='tool_call'),results=events.filter(event=>event.type==='tool_result');
  const repeated=new Map(),reads=[];
  let tinyPath=null,tinyCount=0,firstTinyStop=null;
  const resultByCall=new Map(results.map(event=>[event.call_id,event]));
  calls.forEach((call,toolIndex)=>{
    let args;try{args=JSON.parse(call.arguments);}catch{args={};}
    const key=call.name+':'+hash(JSON.stringify(args));
    if(!repeated.has(key))repeated.set(key,{tool:call.name,arguments_sha256:key.split(':')[1],
      argument_names:Object.keys(args).sort(),count:0});
    repeated.get(key).count++;
    if(call.name==='read')reads.push({path_sha256:hash(String(args.path||'')),
      basename:path.win32.basename(String(args.path||'').replaceAll('/','\\')),offset:args.offset??1,limit:args.limit??2000,
      timestamp:call.timestamp});
    const result=resultByCall.get(call.call_id);
    const tiny=call.name==='read'&&!result?.isError&&Number.isInteger(args.limit)&&args.limit<=5&&result?.result?.total_lines>100;
    tinyCount=tiny?(tinyPath===args.path?tinyCount+1:1):0;tinyPath=tiny?args.path:null;
    if(tinyCount===12&&!firstTinyStop)firstTinyStop={tool_ordinal:toolIndex+1,timestamp:call.timestamp};
  });
  const actualUsage=assistants.reduce((sum,message)=>{
    for(const key of ['input','output','cacheRead','cacheWrite','totalTokens'])
      sum[key]=(sum[key]||0)+(Number(message.usage?.[key])||0);
    return sum;
  },{});
  const contexts=events.filter(event=>event.type==='context');
  const beforeRequests=contexts.filter(event=>event.input_tokens_actual===undefined);
  let projectedRequests=0,projectedTokens=0;
  for(let i=0;i<assistants.length;i++){
    const estimate=beforeRequests[i],message=assistants[i];
    if(!estimate||projectedRequests>=64||projectedTokens+estimate.input_tokens_estimate+estimate.max_output_tokens>2_000_000)break;
    const usage=tok(message.usage);
    projectedTokens+=usage>0&&!['error','aborted'].includes(message.stopReason)?usage:
      estimate.input_tokens_estimate+estimate.max_output_tokens;
    projectedRequests++;
  }
  const readGroups=[...new Set(reads.map(read=>read.path_sha256))].map(key=>{
    const selected=reads.filter(read=>read.path_sha256===key);
    return {path_sha256:key,basename:selected[0].basename,count:selected.length,
      offset_min:Math.min(...selected.map(read=>read.offset)),offset_max:Math.max(...selected.map(read=>read.offset)),
      limits:counter(selected.map(read=>read.limit)),first_timestamp:selected[0].timestamp,last_timestamp:selected.at(-1).timestamp};
  });
  const start=events[0]?.timestamp,end=events.at(-1)?.timestamp;
  return {run_id:id,status:events.findLast(event=>event.type==='done')?.status,
    start_utc:new Date(start).toISOString(),end_utc:new Date(end).toISOString(),elapsed_ms:end-start,
    event_counts:counter(events.map(event=>event.type)),llm_messages:assistants.length,
    stop_reasons:counter(assistants.map(message=>message.stopReason)),usage:actualUsage,
    summed_input_cache_output_tokens:tok(actualUsage),
    messages_with_positive_usage:assistants.filter(message=>tok(message.usage)>0).length,
    tool_counts:counter(calls.map(call=>call.name)),failed_tool_results:results.filter(event=>event.isError).length,
    repeated_argument_signatures:[...repeated.values()].sort((a,b)=>b.count-a.count).slice(0,8),
    read_groups:readGroups,first_tiny_pagination_guard_projection:firstTinyStop,
    last_context:contexts.length?Object.fromEntries(Object.entries(contexts.at(-1)).filter(([key])=>!['type','seq','run_id'].includes(key))):null,
    historical_context_budget_projection:{requests:projectedRequests,charged_tokens:projectedTokens,
      note:'Offline arithmetic using recorded context estimates and usage; not a model replay or an exact measurement of the revised prompt/token estimator.'},
  };
});
const report={schema:'perfumer-run-budget-forensics-v1',source_basename:path.basename(input),source_bytes:bytes.length,
  source_sha256:hash(bytes),read_only:true,model_requests_submitted:0,run_mapping:'Consecutive saved user messages aligned with event run_id groups.',
  total_events:session.events.length,total_messages:session.messages.length,
  total_summed_input_cache_output_tokens:runs.reduce((sum,run)=>sum+run.summed_input_cache_output_tokens,0),
  caveat:'Token volume includes cache reads. Provider pricing and cache discounts are unknown; no currency cost is inferred.',
  runs};
fs.mkdirSync(path.dirname(path.resolve(output)),{recursive:true});
fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({report:path.resolve(output),source_sha256:report.source_sha256,
  runs:runs.map(run=>({run_id:run.run_id,status:run.status,llm_messages:run.llm_messages,
    tool_calls:run.event_counts.tool_call||0,total_tokens:run.summed_input_cache_output_tokens,
    budget_projection:run.historical_context_budget_projection,pagination_projection:run.first_tiny_pagination_guard_projection}))},null,2));
