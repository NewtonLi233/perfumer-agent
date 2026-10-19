import os from 'node:os';

const GiB=1024**3;
const resourceError=message=>Object.assign(new Error(message),{code:'RESOURCE_BUDGET'});
const cancelled=()=>Object.assign(new Error('Calculation cancelled while waiting for scientific resources.'),{name:'AbortError'});

/** One admitted scientific process tree per application, bounded cancellable FIFO. */
export class ScientificBudget {
  constructor({memory=()=>({total:os.totalmem(),free:os.freemem()}),maxQueue=16,maxWaitMs=5*60*1000,maxBytes=8*GiB}={}) {
    this.memory=memory;this.maxQueue=maxQueue;this.maxWaitMs=maxWaitMs;this.maxBytes=maxBytes;
    this.active=false;this.queue=[];
  }
  acquire({signal,onProgress,minBytes=3*GiB}={}) {
    signal?.throwIfAborted();
    if(this.queue.length>=this.maxQueue) return Promise.reject(resourceError('Scientific queue is full. Wait for a running calculation to finish.'));
    return new Promise((resolve,reject)=>{
      const entry={signal,resolve,reject,minBytes};
      const remove=error=>{const i=this.queue.indexOf(entry);if(i<0)return;this.queue.splice(i,1);entry.clean();reject(error);};
      const abort=()=>remove(cancelled());
      const timer=setTimeout(()=>remove(resourceError('Scientific resource wait exceeded five minutes. Retry when the current calculation finishes.')),this.maxWaitMs);
      entry.clean=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
      signal?.addEventListener('abort',abort,{once:true});
      this.queue.push(entry);
      if(this.active) {try{onProgress?.('Waiting for the running scientific calculation to release memory (one process tree at a time).');}catch{}}
      this.drain();
    });
  }
  drain() {
    if(this.active) return;
    while(this.queue.length) {
      const entry=this.queue.shift();entry.clean();
      if(entry.signal?.aborted) {entry.reject(cancelled());continue;}
      const {total,free}=this.memory();
      const reserve=Math.max(GiB,Math.ceil(total*.15));
      const bytes=Math.floor(Math.min(this.maxBytes,free-reserve));
      if(!Number.isFinite(bytes)||bytes<entry.minBytes) {entry.reject(resourceError('Insufficient available memory for this scientific calculation after reserving system memory. Close other memory-intensive work or use a smaller structure.'));continue;}
      this.active=true;let released=false;
      entry.resolve({bytes,release:()=>{if(released)return;released=true;this.active=false;this.drain();}});
      return;
    }
  }
}

const configured=Number(process.env.PERFUMER_SCIENTIFIC_MEMORY_MB);
export const scientificBudget=new ScientificBudget({maxBytes:Number.isFinite(configured)&&configured>0?Math.min(8*GiB,configured*1024**2):8*GiB});
