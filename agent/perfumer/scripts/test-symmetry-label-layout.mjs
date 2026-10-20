import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
const context={window:{}};vm.runInNewContext(fs.readFileSync(new URL('../web/band-display.js',import.meta.url),'utf8'),context);
const layout=(result,width)=>JSON.parse(JSON.stringify(context.window.PerfumerBandDisplay.layoutLabels(result,{width,measure:text=>Array.from(text).length*11})));
function verify(output,width){
  for(const [index,label] of output.labels.entries()){
    assert(label.left>=0&&label.left+label.width<=width);assert(label.top+label.height<=output.height);
    for(const other of output.labels.slice(index+1))assert(!(label.left<other.left+other.width&&other.left<label.left+label.width&&label.top<other.top+other.height&&other.top<label.top+label.height),`${label.text}/${other.text} overlap`);
  }
}
test('shared discontinuous endpoints combine names, deduplicate aliases and keep exact scientific records',()=>{
  const result={kpath_x:[0,.2,.2,.201,1],segment_breaks:[2],highsym_labels:{Gamma:[0],G:[0],X:[1],U:[2],K:[3],M:[4]},eigenvalues_ev:[[[1],[2],[3],[4],[5]]]};
  const before=JSON.stringify(result),out=layout(result,360);verify(out,360);
  assert.deepEqual(out.labels.map(x=>x.text),['Γ','X | U','K','M']);assert(out.rows>1);assert.equal(JSON.stringify(result),before);
});
test('dense neighboring points and long labels never overlap or clip over a range of panel widths',()=>{
  const result={kpath_x:[0,...Array.from({length:24},(_,i)=>.49+i*.0001),1],highsym_labels:{}};
  result.kpath_x.forEach((_,i)=>{result.highsym_labels[i===7?'A genuinely long symmetry label with Γ and subscripts ₁₂₃':'K_'+i]=[i];});
  for(const width of [220,320,480,960]){const out=layout(result,width);verify(out,width);assert.equal(out.labels.length,26);assert(out.rows>2);assert(out.labels.some(x=>x.lines.length>1));}
});
test('the two endpoints stay inside narrow panels, invalid label indices are ignored',()=>{
  const result={kpath_x:[0,1],highsym_labels:{'Long first endpoint':[0],'Long last endpoint':[1],bad:[-1,5,NaN]}};
  for(const width of [140,240,800]){const out=layout(result,width);verify(out,width);assert.equal(out.labels.length,2);assert.deepEqual(out.labels.map(x=>x.x),[0,1]);}
});
