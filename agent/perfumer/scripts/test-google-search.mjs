import assert from 'node:assert/strict';
import {test} from 'node:test';
import {googleSearch} from '../src/google-search.mjs';
import {publicUrl,createWebTools} from '../src/web-tools.mjs';

const grounded={status:'completed',steps:[
  {type:'google_search_call',arguments:{queries:['silicon crystal CIF']}},
  {type:'google_search_result',result:[{search_suggestions:'<style>body{color:#222}</style><a href="https://www.google.com/search?q=silicon">Google Search</a>'}]},
  {type:'model_output',content:[{type:'text',text:'A source describes the silicon structure.',annotations:[
    {type:'url_citation',url:'https://www.crystallography.net/cod/9008565.cif',title:'Crystallography Open Database',start_index:0,end_index:40},
    {type:'url_citation',url:'http://127.0.0.1/secret',title:'Bad source'},
  ]}]},
]};
test('Google official API request is stateless, search-only and never follows redirects',async()=>{
  let requested;
  const result=await googleSearch('silicon crystal CIF',{apiKey:'fixture-search-key',validateUrl:publicUrl,
    fetchImpl:async(url,options)=>{requested={url,options};return Response.json(grounded);}});
  assert.equal(requested.url,'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.equal(requested.options.redirect,'error');
  assert.equal(requested.options.headers['x-goog-api-key'],'fixture-search-key');
  const body=JSON.parse(requested.options.body);assert.equal(body.store,false);assert.deepEqual(body.tools,[{type:'google_search'}]);
  assert.equal(result.provider,'Google Search');assert.equal(result.results.length,1);assert.match(result.results[0].url,/9008565/);
  assert.equal(result.untrusted_external_content,true);assert.equal(result.search_suggestions.length,1);
  assert(!JSON.stringify(result).includes('fixture-search-key'));
});
test('no configuration, ungrounded answers and provider failures cannot masquerade as search results',async()=>{
  await assert.rejects(googleSearch('Si'),{code:'GOOGLE_SEARCH_NOT_CONFIGURED'});
  for(const data of [{steps:[]},{steps:[grounded.steps[2]]},{steps:[grounded.steps[0]]}])
    await assert.rejects(googleSearch('Si',{apiKey:'fixture',fetchImpl:async()=>Response.json(data)}),{code:'SEARCH_UNGROUNDED'});
  await assert.rejects(googleSearch('Si',{apiKey:'fixture',fetchImpl:async()=>Response.json({error:'SECRET MUST NOT LEAK'},{status:403})}),error=>error.code==='GOOGLE_SEARCH_HTTP_ERROR'&&!error.message.includes('SECRET'));
  await assert.rejects(googleSearch('Si',{apiKey:'fixture',fetchImpl:async()=>{throw new Error('URL with secret');}}),error=>error.code==='SEARCH_UNAVAILABLE'&&!error.message.includes('secret'));
});
test('Google requests reject private query data and cancellation before transport',async()=>{
  let count=0;const fetchImpl=async()=>{count++;return Response.json(grounded);};
  for(const query of ['C:\\Users\\someone\\secret.cif','api_key=fixture-secret','', 'x'.repeat(401)])
    await assert.rejects(googleSearch(query,{apiKey:'fixture',fetchImpl}));
  const controller=new AbortController();controller.abort(new Error('cancelled'));
  await assert.rejects(googleSearch('Si',{apiKey:'fixture',fetchImpl,signal:controller.signal}),/cancelled/);
  assert.equal(count,0);
});
test('Google attribution stays in result details and out of model instruction context',async()=>{
  const [tool]=createWebTools({config:{web_search_enabled:true},search:async()=>({...grounded,search_suggestions:['<b>Google</b>']})});
  const result=await tool.execute('search',{query:'Si'});
  assert.deepEqual(result.details.search_suggestions,['<b>Google</b>']);
  assert(!result.content[0].text.includes('<b>'));
});
