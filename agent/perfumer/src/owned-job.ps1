param([Parameter(Mandatory=$true)][string]$LaunchFile)
$ErrorActionPreference = 'Stop'
# Windows 10+: atomically create the worker in a non-breakaway job. The job
# handle belongs only to this launcher; killing it closes the job and its tree.
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.ComponentModel;
public static class PerfumerOwnedJob {
  [StructLayout(LayoutKind.Sequential)] struct SI { public int cb; public IntPtr reserved, desktop, title; public int x,y,xs,ys,xc,yc,fill,flags; public short show,reserved2; public IntPtr reserved3,input,output,error; }
  [StructLayout(LayoutKind.Sequential)] struct SIX { public SI info; public IntPtr attributes; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process,thread; public uint pid,tid; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC { public long processTime,jobTime; public uint flags; public UIntPtr min,max; public uint active; public UIntPtr affinity; public uint priority,scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct IO { public ulong r,w,o,rb,wb,ob; }
  [StructLayout(LayoutKind.Sequential)] struct LIMIT { public BASIC basic; public IO io; public UIntPtr processMemory,jobMemory,peakProcess,peakJob; }
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes,string name);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int cls,ref LIMIT limit,int length);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attr,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref SIX si,out PI pi);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool DuplicateHandle(IntPtr source,IntPtr handle,IntPtr target,out IntPtr copy,uint access,bool inherit,uint options);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle,out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static void Check(bool ok) { if(!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  static IntPtr CopyStd(int kind) { IntPtr copy; Check(DuplicateHandle(GetCurrentProcess(),GetStdHandle(kind),GetCurrentProcess(),out copy,0,true,2)); return copy; }
  public static int Run(string command,string cwd,int ownerPid,ulong memoryLimitBytes) {
    IntPtr job=IntPtr.Zero, attrs=IntPtr.Zero, jobs=IntPtr.Zero, owner=IntPtr.Zero;
    PI pi=new PI(); SIX si=new SIX();
    try {
      owner=OpenProcess(0x100000,false,ownerPid); Check(owner!=IntPtr.Zero);
      job=CreateJobObject(IntPtr.Zero,null); Check(job!=IntPtr.Zero);
      LIMIT limit=new LIMIT(); limit.basic.flags=0x2000; // KILL_ON_JOB_CLOSE; no breakaway
      if(memoryLimitBytes>0) { limit.basic.flags|=0x200; limit.jobMemory=new UIntPtr(memoryLimitBytes); } // total committed bytes of the owned tree
      Check(SetInformationJobObject(job,9,ref limit,Marshal.SizeOf(typeof(LIMIT))));
      IntPtr size=IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref size);
      attrs=Marshal.AllocHGlobal(size); Check(InitializeProcThreadAttributeList(attrs,1,0,ref size));
      jobs=Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobs,job);
      Check(UpdateProcThreadAttribute(attrs,0,new IntPtr(0x2000D),jobs,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero));
      si.info.cb=Marshal.SizeOf(typeof(SIX)); si.info.flags=0x100;
      si.info.input=CopyStd(-10); si.info.output=CopyStd(-11); si.info.error=CopyStd(-12); si.attributes=attrs;
      if(WaitForSingleObject(owner,0)==0) return 125;
      Check(CreateProcess(null,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,true,0x08080000,IntPtr.Zero,cwd,ref si,out pi));
      while(WaitForSingleObject(pi.process,100)==258) { if(WaitForSingleObject(owner,0)==0) return 125; }
      uint code; Check(GetExitCodeProcess(pi.process,out code)); return unchecked((int)code);
    } finally {
      if(job!=IntPtr.Zero) CloseHandle(job);
      if(pi.thread!=IntPtr.Zero) CloseHandle(pi.thread); if(pi.process!=IntPtr.Zero) CloseHandle(pi.process);
      if(si.info.input!=IntPtr.Zero) CloseHandle(si.info.input); if(si.info.output!=IntPtr.Zero) CloseHandle(si.info.output); if(si.info.error!=IntPtr.Zero) CloseHandle(si.info.error);
      if(attrs!=IntPtr.Zero) { DeleteProcThreadAttributeList(attrs); Marshal.FreeHGlobal(attrs); }
      if(jobs!=IntPtr.Zero) Marshal.FreeHGlobal(jobs); if(owner!=IntPtr.Zero) CloseHandle(owner);
    }
  }
}
'@
$launch = Get-Content -Raw -LiteralPath $LaunchFile -Encoding UTF8 | ConvertFrom-Json
exit [PerfumerOwnedJob]::Run([string]$launch.command, [string]$launch.cwd, [int]$launch.ownerPid, [UInt64]$launch.memoryLimitBytes)
