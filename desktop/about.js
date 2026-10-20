'use strict';
const copy={
  headline:['从晶体结构，\n到科学计算结果。','From crystal structure\nto scientific result.'],
  lead:['连接对话、晶体结构、模型预测与 DFT 计算的材料研究工作区。','A materials research workspace connecting conversation, crystal structures, model predictions and DFT calculations.'],
  workflowTitle:['工作流','The workflow'],
  agentTitle:['LLM 助手','LLM agent'],
  agent:['连接已有本机 LLM 或 API，组织研究任务与工具调用。','Coordinates tasks and tools through your local LLM or API service.'],
  relax:['对结构进行预弛豫。弛豫模型可独立更新，能带特征模型保持固定。','Pre-relaxes structures. Relaxation updates are independent of the pinned band feature model.'],
  qe:['执行 DFT 弛豫，记录原子力与实际收敛状态。','Performs DFT relaxation and records forces and convergence.'],
  band:['沿 k 路径预测能带能量，保留结构来源与模型版本。','Predicts band energies along a k-path, retaining the structure and model provenance.'],
  workflowNote:['在同一工作区观察结构、跟进计算并导出结果。Perfumer-band model v1.0 提供机器学习预测，QE 执行 DFT 计算。','Inspect structures, follow calculations and export results from one workspace. Perfumer-band model v1.0 outputs are machine-learning predictions; QE provides the DFT calculations.'],
  institutionsTitle:['开发单位','Development'],
  kyotoName:['能源理工学研究所（IAE）','Institute of Advanced Energy'],
  kyotoUniversity:['京都大学','Kyoto University'],
  sichuanName:['计算机学院','College of Computer Science'],
  sichuanUniversity:['四川大学','Sichuan University'],
  artCredit:['背景：明日方舟调香师。© 鹰角网络 / 悠星。','Background: Arknights — Perfumer. © Hypergryph / Yostar.'],
  source:['立绘来源','Artwork source'],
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
