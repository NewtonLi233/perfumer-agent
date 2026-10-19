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
import resource

folder = Path(sys.argv[1])
settings = json.loads((folder / 'run-settings.json').read_text())
cancel = Path(settings['cancel_file_linux'])
deadline = time.monotonic() + settings['timeout_seconds']
proc = None
stopping = threading.Event()


def tree_rss(root):
    """Read only this launch's Linux descendants/group, never a service-wide kill."""
    records = {}
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit():
            continue
        try:
            fields = (entry / 'stat').read_text().rsplit(')', 1)[1].split()
            records[int(entry.name)] = (int(fields[1]), int(fields[2]), max(0, int(fields[21]))*os.sysconf('SC_PAGE_SIZE'))
        except (OSError, ValueError, IndexError):
            pass
    owned = {root}
    while True:
        more = {pid for pid, (parent, group, _) in records.items() if parent in owned or group == root}
        if more <= owned:
            break
        owned.update(more)
    return sum(records.get(pid, (0, 0, 0))[2] for pid in owned)


def constrain_address_space():
    cap = int(settings.get('per_rank_address_limit_bytes', 0))
    if cap:
        resource.setrlimit(resource.RLIMIT_AS, (cap, cap))

def stop_group():
    stopping.set()
    if proc is not None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        except ProcessLookupError:
            return
        # MPI may exit before one of its descendants, or descendants may ignore
        # TERM. The group is owned by this launch even after its root exits.
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

def watchdog():
    while not stopping.wait(0.5):
        if proc is not None:
            resident = tree_rss(proc.pid)
            status['peak_tree_rss_bytes'] = max(status.get('peak_tree_rss_bytes', 0), resident)
            if resident > settings.get('memory_budget_bytes', float('inf')):
                status['memory_limit_exceeded'] = True
                progress('QE exceeded the reserved memory budget; stopping this calculation process group.')
                stop_group()
                return
        if cancel.exists() or time.monotonic() > deadline:
            stop_group()
            return

def progress(message):
    print(json.dumps({'progress': message}), flush=True)

signal.signal(signal.SIGTERM, lambda *_: stop_group())
signal.signal(signal.SIGINT, lambda *_: stop_group())
status = {'returncode': None, 'timed_out': False, 'cancelled': False, 'memory_limit_exceeded': False}
start = time.monotonic()
try:
    with open(settings.get('slot_lock_path', '/tmp/perfumer-qe.lock'), 'a') as lock:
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
        available = next((int(line.split()[1])*1024 for line in Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemAvailable:')), 0)
        needed = settings.get('resource_usage_plan', {}).get('estimated_peak_bytes', 0)
        if needed and available - 512*1024**2 < needed:
            raise RuntimeError('RESOURCE_BUDGET: insufficient WSL memory for the estimated QE basis after reserving 512 MiB.')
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
                                    bufsize=1, start_new_session=True, preexec_fn=constrain_address_space)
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
sys.exit(0 if status['returncode'] == 0 and not status['timed_out'] and not status['cancelled'] and not status['memory_limit_exceeded'] else 1)
