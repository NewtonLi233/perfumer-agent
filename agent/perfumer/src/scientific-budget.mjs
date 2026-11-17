import os from 'node:os';

const GiB=1024**3;
const resourceError=message=>Object.assign(new Error(message),{code:'RESOURCE_BUDGET'});
const cancelled=()=>Object.assign(new Error('Calculation cancelled while waiting for scientific resources.'),{name:'AbortError'});

/** One admitted scientific process tree per application, bounded cancellable FIFO. */
export class ScientificBudget {
  constructor({memory=()=>({total:os.totalmem(),free:os.freemem()}),maxQueue=16,maxWaitMs=60*60*1000,maxBytes=8*GiB}={}) {
    this.memory=memory;this.maxQueue=maxQueue;this.maxWaitMs=maxWaitMs;this.maxBytes=maxBytes;
    this.active=false;this.queue=[];
  }
  /**
   * minBytes is the budget the calculation must be given; residentBytes is the memory it keeps in use.
   * A scientific process commits more than it touches (program images, allocator reserves), so the
   * budget of a calculation can be larger than the free memory that admits it.
   */
  acquire({signal,onProgress,minBytes=3*GiB,residentBytes=minBytes}={}) {
    signal?.throwIfAborted();
    if(this.queue.length>=this.maxQueue) return Promise.reject(resourceError('Scientific queue is full. Wait for a running calculation to finish.'));
    return new Promise((resolve,reject)=>{
      const entry={signal,resolve,reject,minBytes,residentBytes:Math.min(residentBytes,minBytes)};
      const remove=error=>{const i=this.queue.indexOf(entry);if(i<0)return;this.queue.splice(i,1);entry.clean();reject(error);};
      const abort=()=>remove(cancelled());
      const timer=setTimeout(()=>remove(resourceError(`Scientific resource wait exceeded ${Math.round(this.maxWaitMs/60000)} minutes: another calculation is still running. Retry when it finishes; repeating the call now will wait again.`)),this.maxWaitMs);
      entry.clean=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
      signal?.addEventListener('abort',abort,{once:true});
      this.queue.push(entry);
      if(this.active) {try{onProgress?.('Waiting for the running scientific calculation to finish (one heavy calculation at a time).');}catch{}}
      this.drain();
    });
  }
  drain() {
    if(this.active) return;
    while(this.queue.length) {
      const entry=this.queue.shift();entry.clean();
      if(entry.signal?.aborted) {entry.reject(cancelled());continue;}
      const {total,free}=this.memory();
      // Keep a twentieth of the machine (at least 512 MiB) for the system and the interface.
      const reserve=Math.max(GiB/2,Math.ceil(total*.05)),usable=free-reserve;
      const gb=value=>(Math.max(0,value)/GiB).toFixed(1);
      if(this.maxBytes<entry.minBytes) {
        entry.reject(resourceError(`Scientific memory limit too low: this calculation needs ${gb(entry.minBytes)} GB and PERFUMER_SCIENTIFIC_MEMORY_MB allows ${gb(this.maxBytes)} GB.`));continue;}
      if(!Number.isFinite(usable)||usable<entry.residentBytes) {
        entry.reject(resourceError(`Insufficient available memory: this calculation needs ${gb(entry.residentBytes+reserve)} GB free and ${gb(free)} GB is free now. Close other applications and retry; the structure size is not the cause.`));continue;}
      const bytes=Math.floor(Math.min(this.maxBytes,Math.max(entry.minBytes,usable)));
      this.active=true;let released=false;
      entry.resolve({bytes,release:()=>{if(released)return;released=true;this.active=false;this.drain();}});
      return;
    }
  }
}

const configured=Number(process.env.PERFUMER_SCIENTIFIC_MEMORY_MB);
export const scientificBudget=new ScientificBudget({maxBytes:Number.isFinite(configured)&&configured>0?Math.min(8*GiB,configured*1024**2):8*GiB});
