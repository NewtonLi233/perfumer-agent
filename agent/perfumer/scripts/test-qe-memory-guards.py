"""The real Linux QE launcher (python/run_qe_wsl.py) with bounded fake MPI jobs; no QE, no service.

Shows that the launcher completes a job that behaves, refuses a job its memory plan does not fit, stops a
process tree that exceeds its memory budget, obeys the cancel file, applies the per-rank address limit and
reclaims the whole process tree without touching an unrelated process.

  python scripts/test-qe-memory-guards.py [--work FOLDER]

On Linux it runs directly. On Windows it runs itself inside the WSL distribution named by the Quantum
ESPRESSO configuration (PERFUMER_QE_CONFIG, else %APPDATA%\\Perfumer\\data\\qe-config.json), as the
product does, and reports the result; without that distribution it prints why it was skipped and exits 0.
The work folder defaults to a new folder under /tmp that is removed after a pass; --work (a Linux path)
keeps it. Nothing outside the work folder is written.
"""
import argparse
import json
import os
from pathlib import Path, PureWindowsPath
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[3]
RUNNER = ROOT / 'agent/perfumer/python/run_qe_wsl.py'
LIBRARY = '/perfumer-test-only-lib'
# The launcher runs: <mpi> --bind-to none -np <ranks> <pw> -in qe.in. The fake MPI reads its mode from <pw>.
FAKE_MPI = '''#!/usr/bin/env python3
import json, os, resource, subprocess, sys, time
from pathlib import Path
mode = sys.argv[sys.argv.index('-np') + 2]
record = {'root': os.getpid(), 'group': os.getpgid(0), 'argv': sys.argv[1:],
          'address_limit': resource.getrlimit(resource.RLIMIT_AS)[0],
          'env': {k: os.environ.get(k) for k in ('OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'LD_LIBRARY_PATH')}}
if mode == 'hold':
    child = subprocess.Popen([sys.executable, '-c', 'import time; held = bytearray(64*1024**2); time.sleep(30)'])
    record['child'] = child.pid
Path('fixture-pids.tmp').write_text(json.dumps(record))
os.replace('fixture-pids.tmp', 'fixture-pids.json')
print('fixture ready' if mode == 'hold' else 'JOB DONE.', flush=True)
if mode == 'hold':
    time.sleep(30)
'''
MIB = 1024**2


def linux_path(path):
    """The same mapping as linux_path in python/qe_infer.py."""
    p = PureWindowsPath(str(Path(path).resolve()))
    if not p.drive or len(p.drive) != 2:
        raise ValueError('The repository must be on a local Windows drive to be reached from WSL.')
    return '/mnt/' + p.drive[0].lower() + '/' + '/'.join(p.parts[1:])


def console_text(data):
    """wsl.exe writes its own messages in UTF-16LE unless it honours WSL_UTF8=1; Linux programs write UTF-8."""
    if data.count(b'\x00') > len(data) // 4:
        return data.decode('utf-16-le', errors='replace')
    return data.decode('utf-8', errors='replace')


def skip(reason):
    print(json.dumps({'passed': None, 'skipped': True, 'reason': reason}))
    sys.exit(0)


def run_in_wsl(args):
    config_file = Path(os.environ.get('PERFUMER_QE_CONFIG') or Path(os.environ.get('APPDATA', '')) / 'Perfumer/data/qe-config.json')
    if not config_file.is_file():
        skip(f'no Quantum ESPRESSO configuration at {config_file}')
    distribution = json.loads(config_file.read_text(encoding='utf-8-sig')).get('wsl_distribution')
    if not distribution:
        skip(f'{config_file} names no WSL distribution')
    wsl = shutil.which('wsl.exe') or str(Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32/wsl.exe')
    if not Path(wsl).is_file():
        skip('wsl.exe is not installed')
    env = {**os.environ, 'WSL_UTF8': '1'}
    listed = subprocess.run([wsl, '--list', '--quiet'], capture_output=True, env=env, timeout=120)
    names = {line.strip() for line in console_text(listed.stdout).replace('\x00', '').splitlines() if line.strip()}
    if distribution not in names:
        skip(f'the WSL distribution {distribution!r} named by {config_file} does not exist (installed: {sorted(names)})')
    command = [wsl, '-d', distribution, '--exec', 'python3', linux_path(__file__)] + (['--work', args.work] if args.work else [])
    proc = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, timeout=600,
                          creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    text = console_text(proc.stdout)
    print(text, end='' if text.endswith('\n') else '\n')
    if proc.returncode == 0:
        print(json.dumps({'passed': True, 'wsl_distribution': distribution}))
    sys.exit(proc.returncode)


def running(pid):
    try:
        return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0] != 'Z'
    except FileNotFoundError:
        return False


def run_case(work, fake, mode, budget, sentinel, plan=None):
    folder = work / mode; folder.mkdir()
    cancel = folder / 'cancel'
    settings = dict(timeout_seconds=15, cancel_file_linux=str(cancel), mpi_executable=str(fake), mpi_ranks=1,
        pw_executable='complete' if mode in ('complete', 'refused') else 'hold', library_paths=[LIBRARY],
        memory_budget_bytes=budget, per_rank_address_limit_bytes=128*MIB, slot_lock_path=str(work / 'test-only-qe.lock'),
        **({'resource_usage_plan': plan} if plan else {}))
    (folder / 'run-settings.json').write_text(json.dumps(settings))
    started = time.monotonic()
    proc = subprocess.Popen([sys.executable, str(RUNNER), str(folder)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if mode == 'cancel':
        for _ in range(400):
            if (folder / 'fixture-pids.json').exists():
                break
            time.sleep(.025)
        assert (folder / 'fixture-pids.json').exists(), 'the fake MPI job did not start'
        cancel.touch()
    output = proc.communicate(timeout=30)[0]
    elapsed = time.monotonic() - started
    status = json.loads((folder / 'runner-status.json').read_text())
    pids = json.loads((folder / 'fixture-pids.json').read_text()) if (folder / 'fixture-pids.json').exists() else None
    time.sleep(.1)
    if pids:
        assert all(not running(pids[key]) for key in ('root', 'child') if key in pids), (mode, pids)
        assert pids['group'] == pids['root'] == status['pid'], 'the job does not run in its own process group'
        assert pids['address_limit'] == 128*MIB, pids
        assert pids['argv'] == ['--bind-to', 'none', '-np', '1', settings['pw_executable'], '-in', 'qe.in'], pids
    assert sentinel.poll() is None, 'an unrelated process was stopped'
    return dict(mode=mode, exit_code=proc.returncode, status=status, pids=pids, output=output.strip().splitlines()[-3:],
                elapsed_seconds=round(elapsed, 2))


def run_here(args):
    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix='perfumer-qe-guards-', dir='/tmp'))
    work.mkdir(parents=True, exist_ok=True)
    fake = work / 'fake-mpi.py'
    fake.write_text(FAKE_MPI); fake.chmod(0o700)
    sentinel = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'])
    cases = []
    try:
        case = run_case(work, fake, 'complete', 128*MIB, sentinel); cases.append(case)
        status, pids = case['status'], case['pids']
        assert case['exit_code'] == 0 and status['returncode'] == 0, case
        assert not status['cancelled'] and not status['timed_out'] and not status['memory_limit_exceeded'], status
        assert pids['env']['OMP_NUM_THREADS'] == pids['env']['OPENBLAS_NUM_THREADS'] == pids['env']['MKL_NUM_THREADS'] == '1', pids
        assert pids['env']['LD_LIBRARY_PATH'].startswith(LIBRARY + ':'), pids
        assert 'JOB DONE.' in (work / 'complete/qe.out').read_text()

        case = run_case(work, fake, 'refused', 128*MIB, sentinel, plan={'estimated_peak_bytes': 2**50}); cases.append(case)
        assert case['exit_code'] != 0 and case['pids'] is None and 'pid' not in case['status'], case
        assert case['status']['returncode'] is None and not case['status']['memory_limit_exceeded'], case
        assert any('RESOURCE_BUDGET: insufficient WSL memory' in line for line in case['output']), case

        case = run_case(work, fake, 'memory', 48*MIB, sentinel); cases.append(case)
        assert case['exit_code'] != 0 and case['status']['memory_limit_exceeded'], case
        assert case['status']['peak_tree_rss_bytes'] > 48*MIB and 'child' in case['pids'], case
        assert not case['status']['cancelled'] and not case['status']['timed_out'], case
        assert case['elapsed_seconds'] < 10, case

        case = run_case(work, fake, 'cancel', 128*MIB, sentinel); cases.append(case)
        assert case['exit_code'] != 0 and case['status']['cancelled'], case
        assert not case['status']['memory_limit_exceeded'] and not case['status']['timed_out'], case
        assert case['elapsed_seconds'] < 10, case
    except BaseException:
        print(json.dumps({'passed': False, 'work': str(work), 'cases': cases}, indent=2), flush=True)
        raise
    finally:
        sentinel.terminate(); sentinel.wait(timeout=5)
    (work / 'evidence.json').write_text(json.dumps(dict(passed=True, cases=cases), indent=2))
    summary = [dict(mode=c['mode'], exit_code=c['exit_code'], elapsed_seconds=c['elapsed_seconds'],
                    **{k: c['status'].get(k) for k in ('memory_limit_exceeded', 'cancelled', 'peak_tree_rss_bytes')}) for c in cases]
    if args.work:
        print(json.dumps(dict(passed=True, evidence=str(work / 'evidence.json'), cases=summary)))
    else:
        shutil.rmtree(work)
        print(json.dumps(dict(passed=True, cases=summary)))


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--work', help='Linux work folder to keep (default: a new folder under /tmp, removed after a pass)')
    args = parser.parse_args()
    if os.name == 'nt':
        run_in_wsl(args)
    elif not Path('/proc').is_dir():
        skip('the QE launcher needs a Linux /proc file system')
    else:
        run_here(args)


if __name__ == '__main__':
    main()
