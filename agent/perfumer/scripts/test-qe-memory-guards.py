"""Run the actual Linux QE launcher with bounded fake MPI jobs, no QE or service changes."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time

parser=argparse.ArgumentParser();parser.add_argument('--work',required=True);args=parser.parse_args()
root=Path(__file__).resolve().parents[3];work=Path(args.work);work.mkdir(parents=True,exist_ok=True)
runner=root/'agent/perfumer/python/run_qe_wsl.py'
fake=work/'fake-mpi.py'
fake.write_text('#!/usr/bin/env python3\nimport os,json,subprocess,sys,time\nfrom pathlib import Path\nchild=subprocess.Popen([sys.executable,"-c","import time; held=bytearray(64*1024**2); time.sleep(30)"])\nPath("fixture-pids.json").write_text(json.dumps({"root":os.getpid(),"child":child.pid}))\nprint("fixture ready",flush=True)\ntime.sleep(30)\n')
fake.chmod(0o700)
def running(pid):
    try:return Path(f'/proc/{pid}/stat').read_text().rsplit(')',1)[1].split()[0]!='Z'
    except FileNotFoundError:return False
sentinel=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'])
cases=[]
try:
    for mode in ('memory','cancel'):
        folder=work/mode;folder.mkdir(exist_ok=True);cancel=folder/'cancel'
        if cancel.exists():cancel.unlink()
        settings=dict(timeout_seconds=15,cancel_file_linux=str(cancel),mpi_executable=str(fake),mpi_ranks=1,pw_executable='/unused',library_paths=[],
            memory_budget_bytes=(48 if mode=='memory' else 128)*1024**2,per_rank_address_limit_bytes=128*1024**2,
            slot_lock_path=str(work/'test-only-qe.lock'))
        (folder/'run-settings.json').write_text(json.dumps(settings))
        proc=subprocess.Popen([sys.executable,str(runner),str(folder)],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
        started=time.monotonic()
        if mode=='cancel':
            for _ in range(200):
                if (folder/'fixture-pids.json').exists():break
                time.sleep(.025)
            assert (folder/'fixture-pids.json').exists()
            cancel.touch()
        output=proc.communicate(timeout=20)[0]
        status=json.loads((folder/'runner-status.json').read_text())
        pids=json.loads((folder/'fixture-pids.json').read_text())
        assert proc.returncode!=0,(mode,output,status)
        assert status['memory_limit_exceeded'] if mode=='memory' else status['cancelled']
        time.sleep(.1)
        assert all(not running(pid) for pid in pids.values()),pids
        assert sentinel.poll() is None
        cases.append(dict(mode=mode,status=status,pids=pids,tree_reclaimed=True,unrelated_alive=True,elapsed_seconds=time.monotonic()-started))
finally:
    sentinel.terminate();sentinel.wait(timeout=5)
(work/'evidence.json').write_text(json.dumps(dict(passed=True,cases=cases),indent=2))
print(json.dumps(dict(passed=True,evidence=str(work/'evidence.json'))))
