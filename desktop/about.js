'use strict';
const copy={
  headline:['从晶体结构，\n到科学计算结果。','From crystal structure\nto scientific result.'],
  lead:['连接对话、晶体结构、模型预测与 DFT 计算的材料研究工作区。','A materials research workspace connecting conversation, crystal structures, model predictions and DFT calculations.'],
  workflowTitle:['工作流','The workflow'],
  agentTitle:['LLM 助手','LLM agent'],
  agent:['通过本机 LLM 或 API 服务规划任务、调用工具。','Plans the task and calls the tools through your local LLM or API service.'],
  relax:['先把原子移到接近平衡的位置，再交给 DFT。','Moves the atoms close to equilibrium before the DFT stage.'],
  qe:['用 DFT 完成弛豫，记录原子力和收敛过程。','Finishes the relaxation with DFT and records the forces and convergence.'],
  band:['沿高对称路径预测能带，给出带隙大小、类型和带边位置。','Predicts the bands along the high-symmetry path and reports the band gap, its type and where the band edges lie.'],
  workflowNote:['在同一工作区查看结构、跟进计算并导出结果。','Inspect structures, follow calculations and export results from one workspace.'],
  institutionsTitle:['开发单位','Development'],
  kyotoName:['能源理工学研究所（IAE）','Institute of Advanced Energy'],
  kyotoUniversity:['京都大学','Kyoto University'],
  sichuanName:['计算机学院','College of Computer Science'],
  sichuanUniversity:['四川大学','Sichuan University'],
  matsudaGroup:['Kazunari Matsuda 课题组','Kazunari Matsuda Group'],
  lvGroup:['Jiancheng Lv 课题组','Jiancheng Lv Group'],
};
function applyLanguage(language){
  const lang=language==='zh'?'zh':'en',index=lang==='zh'?0:1;
  document.documentElement.lang=lang;
  document.title=lang==='zh'?'关于 Perfumer':'About Perfumer';
  for(const node of document.querySelectorAll('[data-copy]')){const entry=copy[node.dataset.copy];if(entry)node.textContent=entry[index];}
}
async function start(){
  const bridge=window.perfumerDesktop;
  let info={version:'',language:'en'};
  try{if(bridge?.aboutInfo)info=await bridge.aboutInfo();}catch{ /* Content remains readable without the desktop bridge. */ }
  document.querySelector('#version').textContent=info.version?`v${info.version}`:'';
  document.querySelector('#version').hidden=!info.version;
  applyLanguage(info.language);
  bridge?.onLanguage?.(language=>applyLanguage(typeof language==='string'?language:language?.language));
  document.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();bridge?.close?.();}});
}
void start();
