import test from 'node:test';
import assert from 'node:assert/strict';
import {localizeProgress,localizeDownload,localizedToolSummary,RELAX_MODEL_LABEL,BAND_MODEL_LABEL} from '../../agent/perfumer/src/language.mjs';

test('legacy and current relaxation progress render canonical names in either language',()=>{
  assert.equal(RELAX_MODEL_LABEL,'Perfumer-relax model');assert.equal(BAND_MODEL_LABEL,'Perfumer-band model');
  for(const label of ['Perfumer relax model','Perfumer relax model v1.0','Perfumer-relax model','Perfumer-relax model v1.2.3','MACE/FIRE']){
    assert.equal(localizeProgress(label+' pre-relaxation started.','en'),'Perfumer-relax model pre-relaxation started.');
    assert.equal(localizeProgress(label+' pre-relaxation started.','zh'),'Perfumer-relax model 预弛豫已开始。');
    assert.equal(localizeProgress(label+': 2/20 steps (budget), max force 0.3 eV/A.','zh'),'Perfumer-relax model：已完成 2/20 步（最多步数），最大力 0.3 eV/Å。');
  }
  assert.equal(localizeProgress('AI converged. Preparing real QE DFT relaxation.','zh'),'Perfumer-relax model 已收敛，正在准备真实 QE 弛豫计算。');
});

test('historical band download metadata is retained separately from the canonical display name',()=>{
  for(const model_version of ['pooled_point_lr1e4_final','Perfumer-band model v1.0','Perfumer-band model v2.0','unknown']){
    const file={filename:'ml_bands.json',model_version,path:'unchanged/ml_bands.json'};
    for(const language of ['zh','en']){
      const displayed=localizeDownload(file,language);
      assert.match(displayed.label,/Perfumer-band model/);assert.doesNotMatch(displayed.label,/ v[0-9]/);
      assert.equal(displayed.model_version,model_version);assert.equal(displayed.path,file.path);
      assert.equal(file.model_version,model_version);
    }
  }
  assert.match(localizedToolSummary('relax_structure',{phases:[{steps:12}],converged:true,fmax_final_ev_per_A:.02},'en'),/^Perfumer-relax model completed 12 steps/);
});
