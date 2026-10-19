/* Read-only research sources belong to their own tool call's native disclosure. */
(function(root){
  'use strict';
  const isResearch=name=>name==='web_search'||name==='fetch_web_page';
  const pick=(zh,en)=>typeof uiLanguage!=='undefined'&&uiLanguage==='zh'?zh:en;
  const text=(value,limit=2000)=>typeof value==='string'?value.slice(0,limit):'';
  function safeURL(value){
    if(typeof value!=='string'||value.length>4096||/[\x00-\x20\x7f\\]/.test(value))return null;
    try{const url=new URL(value);return ['http:','https:'].includes(url.protocol)&&url.hostname&&!url.username&&!url.password?url:null;}catch{return null;}
  }
  function element(tag,className,value){const node=document.createElement(tag);if(className)node.className=className;if(value)node.textContent=value;return node;}
  function parseArgs(args){try{return typeof args==='string'?JSON.parse(args):args||{};}catch{return {};}}
  function setup(row,args){
    if(!row||!isResearch(row.dataset.tool))return;
    row.classList.add('research-tool');
    row.researchArgs=parseArgs(args);
    row.querySelector('.input-label').hidden=true;row.querySelector('.targs').hidden=true;
    const icon=row.querySelector('.tool-symbol');
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'),path=document.createElementNS(svg.namespaceURI,'path');
    svg.setAttribute('viewBox','0 0 24 24');path.setAttribute('d','M10.5 3a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15m5.5 13 5 5');svg.append(path);icon.replaceChildren(svg);
    refresh(row);
  }
  function sourceList(event){
    const result=event.result||{},details=result.details&&typeof result.details==='object'?result.details:result;
    let entries=[];
    if(event.name==='fetch_web_page')entries=[{...details,url:details.source_url||details.url}];
    else entries=Array.isArray(details.results)?details.results:Array.isArray(details.sources)?details.sources:[];
    const seen=new Set(),sources=[];
    for(const item of entries){
      if(!item||typeof item!=='object')continue;
      const url=safeURL(item.url);if(!url||seen.has(url.href))continue;
      seen.add(url.href);sources.push({...item,url});
      if(sources.length===20)break;
    }
    return {details,sources};
  }
  function preview(value,label){
    const box=element('details','research-preview'),heading=element('summary','',label),body=element('p','research-preview-text',text(value,12000));
    box.append(heading,body);return box;
  }
  function sourceNode(source){
    const item=element('article','research-source-item');item.setAttribute('role','listitem');
    const link=element('a','research-source-link');link.href=source.url.href;link.target='_blank';link.rel='noopener noreferrer';link.title=source.url.href;
    const host=source.url.hostname.replace(/^www\./i,''),icon=element('span','research-site-icon',host.match(/[a-z0-9]/i)?.[0].toUpperCase()||'↗');icon.setAttribute('aria-hidden','true');
    const copy=element('span','research-source-copy');copy.append(element('span','research-source-url',source.url.href));
    const title=text(source.title,300);if(title&&title!==source.url.hostname&&title!==source.url.href)copy.append(element('span','research-source-title',title));
    link.append(icon,copy);item.append(link);
    const excerpt=text(source.snippet||source.description||source.excerpt,420);if(excerpt)item.append(element('p','research-source-excerpt',excerpt));
    const content=text(source.content||source.text,12000);if(content&&content!==excerpt)item.append(preview(content,pick('预览摘要','Preview excerpt')));
    return item;
  }
  function refresh(row){
    if(!row?.classList.contains('research-tool'))return;
    row.querySelector('.tname').textContent=pick('搜索','Search');
    const detail=row.querySelector('.tool-detail'),event=row.researchResult;
    const old=detail.querySelector('.research-content'),opened=[...old?.querySelectorAll('.research-preview')||[]].map(node=>node.open);
    const content=element('div','research-content');
    const args=row.researchArgs||{},request=event?sourceList(event).details:{};
    const query=row.dataset.tool==='web_search'?text(request.query||args.query,400):text(args.url,4096);
    if(query){const line=element('p','research-request');line.append(element('span','research-request-label',row.dataset.tool==='web_search'?pick('搜索词','Query'):pick('读取网页','Read page')),element('span','research-request-value',query));content.append(line);}
    if(event){
      const failed=event.isError||['failed','cancelled','interrupted'].includes(event.status);
      const {details,sources}=sourceList(event);
      if(failed){
        const status=event.status==='cancelled'?pick('已取消搜索。','Search cancelled.'):event.status==='interrupted'?pick('搜索已中断。','Search interrupted.'):pick('搜索未完成。','Search did not complete.');
        const summary=row.querySelector('.tsum');summary.textContent=status;summary.title=status;
        content.append(element('p','research-notice',status));
        const error=text(details.error||details.message||event.summary,1800);if(error)content.append(element('p','research-error',error));
      }else{
        const list=element('div','research-sources');list.setAttribute('role','list');list.setAttribute('aria-label',pick('网页来源','Web sources'));
        for(const source of sources)list.append(sourceNode(source));
        if(sources.length)content.append(list);else content.append(element('p','research-notice',pick('未返回可打开的网页来源。','No usable web sources were returned.')));
        if(row.dataset.tool==='web_search'){
          if(text(details.summary))content.append(preview(details.summary,pick('搜索摘要','Search summary')));
          const provider=safeURL(details.source_url);if(provider){const link=element('a','research-provider',pick('在 Google Search 中查看','Open in Google Search'));link.href=provider.href;link.target='_blank';link.rel='noopener noreferrer';content.append(link);}
        }
        // search_suggestions contains provider HTML. It is never inserted or embedded.
        const summary=row.querySelector('.tsum');summary.textContent=row.dataset.tool==='web_search'?pick(`${sources.length} 条来源 · Google Search`,`${sources.length} ${sources.length===1?'source':'sources'} · Google Search`):pick('已读取网页','Read web page');summary.title=summary.textContent;
      }
    }
    if(old)old.replaceWith(content);else detail.prepend(content);
    [...content.querySelectorAll('.research-preview')].forEach((node,index)=>{node.open=!!opened[index];});
  }
  function render(row,event){
    if(!row||!isResearch(event.name))return;
    if(!row.classList.contains('research-tool'))setup(row,row.querySelector('.targs')?.textContent);
    row.researchResult=event;refresh(row);
  }
  root.PerfumerResearch={isResearch,safeURL,setup,render};
  root.addEventListener('perfumer:language',()=>document.querySelectorAll('.research-tool').forEach(refresh));
})(window);
