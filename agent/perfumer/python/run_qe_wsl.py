"""Small stdlib-only WSL runner. Owns and cleans up its MPI process group."""
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time

folder = Path(sys.argv[1])
settings = json.loads((folder / 'run-settings.json').read_text())
cancel = Path(settings['cancel_file_linux'])
deadline = time.monotonic() + settings['timeout_seconds']
proc = None
stopping = threading.Event()

def stop_group():
    stopping.set()
    if proc is not None and proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

def watchdog():
    while not stopping.wait(0.5):
        if cancel.exists() or time.monotonic() > deadline:
            stop_group()
            return

def progress(message):
    print(json.dumps({'progress': message}), flush=True)

signal.signal(signal.SIGTERM, lambda *_: stop_group())
signal.signal(signal.SIGINT, lambda *_: stop_group())
status = {'returncode': None, 'timed_out': False, 'cancelled': False}
start = time.monotonic()
try:
    with open('/tmp/perfumer-qe.lock', 'a') as lock:
        progress('Waiting for local QE calculation slot…')
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if cancel.exists() or time.monotonic() > deadline:
                    raise TimeoutError('QE queue wait cancelled or timed out')
                time.sleep(0.5)
        if cancel.exists() or time.monotonic() > deadline:
            raise TimeoutError('QE job cancelled or timed out before launch')
        env = os.environ.copy()
        env.update(OMP_NUM_THREADS='1', OPENBLAS_NUM_THREADS='1', MKL_NUM_THREADS='1',
                   OMPI_ALLOW_RUN_AS_ROOT='1', OMPI_ALLOW_RUN_AS_ROOT_CONFIRM='1',
                   GFORTRAN_UNBUFFERED_ALL='y')
        env['LD_LIBRARY_PATH'] = ':'.join(settings['library_paths']) + ':' + env.get('LD_LIBRARY_PATH', '')
        command = [settings['mpi_executable'], '--bind-to', 'none', '-np', str(settings['mpi_ranks']),
                   settings['pw_executable'], '-in', 'qe.in']
        status['command'] = command
        with (folder / 'qe.out').open('w', encoding='utf-8') as out:
            proc = subprocess.Popen(command, cwd=folder, env=env, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, text=True, errors='replace',
                                    bufsize=1, start_new_session=True)
            status['pid'] = proc.pid
            (folder / 'runner-status.json').write_text(json.dumps(status))
            threading.Thread(target=watchdog, daemon=True).start()
            progress('Quantum ESPRESSO pw.x started: actual DFT relax calculation.')
            scf_count = 0
            for line in proc.stdout:
                out.write(line); out.flush()
                if line.lstrip().startswith('!') and 'total energy' in line:
                    scf_count += 1
                    progress(f'QE ionic evaluation {scf_count}: {line.strip()}')
            status['returncode'] = proc.wait()
finally:
    stop_group()
    status.update(wall_seconds=time.monotonic() - start,
                  timed_out=time.monotonic() > deadline, cancelled=cancel.exists())
    (folder / 'runner-status.json').write_text(json.dumps(status, indent=2))
sys.exit(0 if status['returncode'] == 0 and not status['timed_out'] and not status['cancelled'] else 1)
