import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildSessionMemory,searchSessionMemory} from '../src/memory.mjs';
import {createContextManager} from '../src/context.mjs';

const row=[-4,-3,-2,-1,.4,.1,.8,.3,.5,.6,.7,.9];
const historical=()=>({convention:'vb',model_version:'Perfumer-band model v1.0',geometry_source:'original',
  raw_eigenvalues_ev:[[row.slice(),row.slice()]],eigenvalues_ev:[[row.slice(),row.slice()]],
  analysis:{schema_version:'perfumer-band-analysis-v1',band_gap_ev:.7,is_metallic_by_prediction:false,
    validity:{status:'rank_inconsistent'},rank_order:{observed_consistent:false}}});
const session=result=>({id:'band-history',events:[{type:'tool_result',name:'predict_band_structure',result}]});
const tool=result=>({role:'toolResult',toolName:'predict_band_structure',toolCallId:'bands',
  content:[{type:'text',text:'Old gap 0.7 eV; rank ordering is inconsistent.'}],details:result,timestamp:3});
const user=content=>({role:'user',content,timestamp:1});
const assistant=text=>({role:'assistant',content:[{type:'text',text},
  {type:'toolCall',id:'bands',name:'predict_band_structure',arguments:{structure_spec:'uploads/test.json'}}],timestamp:2});
const manager=()=>createContextManager({contextLength:16384,maxOutputTokens:2048,systemPrompt:'Materials computation'}).transform;

test('session memory recomputes all-six overlap instead of carrying old fixed-column gap',()=>{
  const input=session(historical()),snapshot=structuredClone(input),memory=buildSessionMemory(input);
  const fields=memory.facts[0].fields;
  assert(Math.abs(fields.nominal_indirect_gap_ev+.1)<1e-12);
  assert(Math.abs(fields.band_overlap_ev-.1)<1e-12);
  assert.equal(fields.classification,'predicted_band_overlap');
  assert.equal(fields.analysis_source,'raw_model_samples');
  assert(!Object.hasOwn(fields,'band_gap_ev'));
  assert(!Object.hasOwn(fields,'is_metallic_by_prediction'));
  const found=searchSessionMemory(input,'band overlap',{maxChars:2000});
  assert(found.some(item=>item.excerpt.includes('band_overlap_ev')));
  assert(!found.some(item=>item.excerpt.includes('"band_gap_ev":0.7')));
  assert.deepEqual(input,snapshot);
});

test('within-group inversion does not suppress a positive gap in session memory',()=>{
  const data=historical();for(const channel of data.raw_eigenvalues_ev)for(const values of channel)
    for(let index=6;index<12;index++)values[index]+=2;
  const fields=buildSessionMemory(session(data)).facts[0].fields;
  assert(Math.abs(fields.band_gap_ev-1.9)<1e-12);
  assert.equal(fields.eligible_for_gap_target,true);
  assert.equal(fields.classification,'predicted_positive_gap');
});

test('ordinary model context refreshes legacy band text without rewriting saved messages',async()=>{
  const messages=[user('Predict these bands.'),assistant('Calculating.'),tool(historical()),user('Explain the result.')];
  const snapshot=structuredClone(messages),output=await manager()(messages);
  const updated=output.find(message=>message.role==='toolResult');
  assert.match(updated.content[0].text,/Predicted band-group overlap: 0.1 eV/);
  assert.doesNotMatch(updated.content[0].text,/Old gap|rank ordering is inconsistent|"band_gap_ev":0.7/);
  assert.equal(updated.toolCallId,'bands');
  assert.equal(updated.details.analysis.band_gap_ev,null);
  assert.deepEqual(messages,snapshot);
});

test('compacted context keeps signed separation and overlap with the old gap removed',async()=>{
  const messages=[user('Predict uploads/test.json.'),assistant('Old explanation. '.repeat(4500)),tool(historical()),user('Continue.')];
  const snapshot=structuredClone(messages),output=await manager()(messages);
  assert.match(output[0].content,/Historical reference data/);
  const records=JSON.parse(output[0].content.split('\n').slice(1).join('\n'));
  const fields=records.find(record=>record.tool==='predict_band_structure').fields;
  assert(Math.abs(fields.nominal_indirect_gap_ev+.1)<1e-12);
  assert(Math.abs(fields.band_overlap_ev-.1)<1e-12);
  assert(!Object.hasOwn(fields,'band_gap_ev'));
  assert(!Object.hasOwn(fields,'is_metallic_by_prediction'));
  assert.deepEqual(messages,snapshot);
});

test('malformed arrays cannot revive saved gap values and legacy smoothed records stay saved',()=>{
  const malformed=historical();malformed.raw_eigenvalues_ev=[[[NaN]]];malformed.eigenvalues_ev=[[[NaN]]];
  const invalid=buildSessionMemory(session(malformed)).facts[0].fields;
  assert.equal(invalid.analysis_source,'unavailable');assert(!Object.hasOwn(invalid,'band_gap_ev'));
  const smoothed=historical();delete smoothed.raw_eigenvalues_ev;smoothed.smoothed=true;
  const saved=buildSessionMemory(session(smoothed)).facts[0].fields;
  assert.equal(saved.analysis_source,'saved_analysis');assert.equal(saved.band_gap_ev,.7);
  assert(!Object.hasOwn(saved,'band_overlap_ev'));
});
