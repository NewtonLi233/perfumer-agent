/** Small transport diagnostics, without request bodies, headers or credentials. */
export function errorDiagnostics(error, phase) {
  const details = {phase:error?.phase || phase || 'request'};
  if (error?.code) details.code=String(error.code);
  if (error?.name) details.name=String(error.name);
  if (error?.endpoint) {
    try {const url=new URL(error.endpoint);details.endpoint=url.origin+url.pathname;}catch{}
  }
  const causes=[];
  for(let cause=error?.cause;cause&&causes.length<4;cause=cause.cause) {
    causes.push({name:String(cause.name||'Error'),...(cause.code?{code:String(cause.code)}:{})});
  }
  if(causes.length)details.causes=causes;
  return details;
}
