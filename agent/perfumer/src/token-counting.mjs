/** Local token accounting. No text is sent to a token-counting service. */
import {createRequire} from 'node:module';
import {Tiktoken} from 'js-tiktoken/lite';
const require=createRequire(import.meta.url),encoders=new Map();

// OpenAI's published tiktoken/model.py mapping, pinned with js-tiktoken 1.0.21.
// Unknown model families deliberately do not inherit an OpenAI tokenizer.
export function knownEncoding(model,provider) {
  if(provider && !['openai','custom'].includes(provider)) return null;
  const id=String(model||'');
  if(/^(?:gpt-5|gpt-4\.1(?:-|$)|gpt-4\.5-|gpt-4o(?:-|$)|chatgpt-4o-|o1(?:-|$)|o3(?:-|$)|o4-mini(?:-|$)|ft:gpt-4o)/.test(id)) return 'o200k_base';
  if(/^(?:gpt-4(?:-|$)|gpt-3\.5(?:-|$)|gpt-35-turbo(?:-|$)|ft:gpt-4|ft:gpt-3\.5-turbo)/.test(id)) return 'cl100k_base';
  return null;
}

export function conservativeTextTokens(value) {
  const text=String(value??'');let count=0;
  // Scientific decimal runs are bounded to two digits per token; separators
  // cost one token each. UTF-8 bytes conservatively cover CJK/emoji byte tokens.
  for(const part of text.match(/\S{33,}|[A-Za-z]+|[0-9]+|\s+|[^A-Za-z0-9\s]/gu)||[]) {
    // Long unbroken data, DNA, identifiers and mixed-case encoded strings are
    // not English prose. A byte bound avoids optimistic counting for them.
    if(/^\S{33,}$/u.test(part)) count+=Buffer.byteLength(part,'utf8');
    else if(/^[A-Za-z]+$/.test(part)) count+=(part.length>16||/[A-Z].*[A-Z]|[a-z][A-Z]/.test(part))?part.length:Math.ceil(part.length/3);
    else if(/^[0-9]+$/.test(part)) count+=Math.ceil(part.length/2);
    else if(/^\s+$/.test(part)) count+=Math.ceil(Buffer.byteLength(part,'utf8')/2);
    else count+=Buffer.byteLength(part,'utf8');
  }
  return Math.ceil(count*1.1);
}

export function createTextTokenCounter({model,provider,builtin=false}={}) {
  const encoding=builtin?null:knownEncoding(model,provider);
  if(!encoding) return Object.assign(conservativeTextTokens,{method:'conservative-scientific-estimate'});
  if(!encoders.has(encoding)) {
    const ranks=require('js-tiktoken/ranks/'+encoding);
    encoders.set(encoding,new Tiktoken(ranks.default||ranks));
  }
  const encoder=encoders.get(encoding);
  // Treat special-looking markers as ordinary user text. Budgeting must not
  // reject user data just because it contains a reserved token spelling.
  const count=Object.assign(value=>{
    const text=String(value??'');
    // Pure JS BPE can take quadratic time on a giant unbroken token. Such
    // scientific/encoded inputs use a fast conservative byte bound instead.
    if(/\S{4096}/u.test(text)) {count.usedByteFallback=true;return Buffer.byteLength(text,'utf8');}
    return encoder.encode(text,[],[]).length;
  },{method:encoding,usedByteFallback:false});
  return count;
}
