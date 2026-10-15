// A visible-command behavior guard, not an OS/network sandbox. Ordinary local
// science scripts remain available; dedicated web tools own authorized lookup.
export function hasDirectShellNetworkOperation(command) {
  const text=String(command||'');
  return /\b(?:curl|wget)(?:\.exe)?\b|\b(?:Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|bitsadmin|iwr|irm)\b/i.test(text)
    || /\bcertutil(?:\.exe)?\b[^\n]*-(?:urlcache|verifyctl)\b/i.test(text)
    || /\b(?:from|import)\s+(?:urllib|requests|httpx|aiohttp|socket|http\.client|ftplib|paramiko|mp_api)\b/i.test(text)
    || /\b(?:urllib|requests|httpx|aiohttp|socket|http\.client|ftplib|paramiko|mp_api)\s*\./i.test(text)
    || /\b(?:urlopen|urlretrieve|fetch|WebSocket)\s*\(/i.test(text)
    || /\b(?:require\s*\(\s*|from\s+|import\s*)['"](?:node:)?(?:https?|net|tls|dgram)['"]/i.test(text)
    || /\b(?:https?|net|tls|dgram)\s*\.\s*(?:request|get|connect|createConnection|createSocket)\s*\(/i.test(text)
    || /\b(?:pip3?|uv|npm|npx|conda)\b[^\n;&|]*\b(?:install|add|update)\b/i.test(text)
    || /\bgit\s+(?:clone|fetch|pull|push)\b/i.test(text);
}

export function createShellNetworkGuard({authorized=false,language='en',limit=3,onTrip=()=>{}}={}) {
  let rejected=0,failure=null;
  const reason=language==='zh'
    ? authorized?'请使用本轮已授权的 web_search / fetch_web_page 联网工具。不得通过 bash、网络客户端或猜测 API 路径绕过专用工具。'
      :'本轮用户没有明确要求联网，已阻止此网络操作。请使用本地材料库或本地文件；需要联网时请先取得用户的明确请求。'
    : authorized?'Use the web_search / fetch_web_page tools enabled for this turn. Do not bypass them with bash, network clients, or guessed API routes.'
      :'The current user request did not explicitly authorize online access. This network operation was blocked. Use the local material library/files, or obtain an explicit request to go online.';
  return {
    get failure(){return failure;},
    beforeToolCall({toolCall,args}){
      if(toolCall.name!=='bash'||!hasDirectShellNetworkOperation(args?.command))return;
      rejected++;
      if(rejected>=limit){
        failure=new Error(reason+(language==='zh'?' 连续尝试已被停止。':' Repeated attempts have been stopped.'));
        failure.code='SHELL_NETWORK_BLOCKED';failure.phase='tool_execution';failure.tool_name='bash';failure.repeat_count=rejected;
        onTrip(failure);
      }
      return {block:true,terminate:!!failure,reason};
    },
    shouldStopAfterTurn(){return !!failure;},
  };
}
