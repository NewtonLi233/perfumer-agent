"""Managed WSL verification: dependencies, mounted paths, and a tiny real Si SCF."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import atexit
import fcntl

root, token, mode = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
assert Path('/etc/perfumer-qe-owner').read_text().strip() == token
try:
    os.setsid()
except PermissionError:
    pass
assert os.getpgrp() == os.getpid()
pid_file = Path('/tmp') / ('perfumer-qe-verify-' + token + '.pid')
pid_file.write_text(str(os.getpid()))
atexit.register(lambda: pid_file.unlink(missing_ok=True))
prefix=Path('/opt/perfumer-qe')
for executable in ('/usr/bin/python3', str(prefix/'bin/pw.x'), str(prefix/'bin/mpirun')):
    assert Path(executable).is_file(), executable
for executable in (str(prefix/'bin/pw.x'), str(prefix/'bin/mpirun')):
    linked = subprocess.run(['ldd', executable], capture_output=True, text=True, timeout=20)
    assert linked.returncode == 0 and 'not found' not in linked.stdout + linked.stderr, linked.stdout
env = {**os.environ, 'LD_LIBRARY_PATH':str(prefix/'lib'), 'OMP_NUM_THREADS': '1', 'OPENBLAS_NUM_THREADS': '1', 'MKL_NUM_THREADS': '1',
       'OMPI_ALLOW_RUN_AS_ROOT': '1', 'OMPI_ALLOW_RUN_AS_ROOT_CONFIRM': '1'}
qe_record=json.loads(next((prefix/'conda-meta').glob('qe-7.5-*.json')).read_text())
assert qe_record['version']=='7.5'
version = qe_record['version']+' ('+qe_record['build']+')'
metadata = json.loads((root / 'SSSP_1.3.0_PBE_efficiency.json').read_text())
for symbol, info in metadata.items():
    file = root / 'pseudos' / info['filename']
    assert file.is_file() and hashlib.md5(file.read_bytes()).hexdigest() == info['md5'], symbol
result = {'success': True, 'qe_package_version': version, 'python': sys.version,
          'mpi': subprocess.run([str(prefix/'bin/mpirun'), '--version'], env=env, capture_output=True, text=True,
                                check=True, timeout=20).stdout.splitlines()[0],
          'pseudopotentials': len(metadata), 'all_pseudopotential_checksums_verified': True,
          'verification': 'dependency and pseudopotential check', 'scf_run': False}
if mode == 'scf':
    calculation_lock = open('/tmp/perfumer-qe.lock', 'a')
    try:
        fcntl.flock(calculation_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise RuntimeError('A QE calculation is running. Wait for it to finish, then Resume setup.')
    info = metadata['Si']
    # A disposable, fixed 2-atom diamond Si SCF at SSSP recommended cutoffs.
    # This checks working MPI/QE/pseudopotentials, not geometry convergence.
    workspace = root / 'verification' / ('si-scf-' + str(time.time_ns()))
    workspace.mkdir(parents=True)
    (workspace / 'pseudo').mkdir()
    shutil.copy2(root / 'pseudos' / info['filename'], workspace / 'pseudo' / info['filename'])
    text = f'''&CONTROL
 calculation='scf', prefix='perfumer_verify', pseudo_dir='./pseudo', outdir='./scratch',
 disk_io='none', tprnfor=.true., max_seconds=120
/
&SYSTEM
 ibrav=2, celldm(1)=10.26, nat=2, ntyp=1,
 ecutwfc={float(info['cutoff_wfc'])}, ecutrho={float(info['cutoff_rho'])},
 input_dft='PBE', occupations='fixed'
/
&ELECTRONS
 conv_thr=1.0d-7, electron_maxstep=100, mixing_beta=0.3
/
ATOMIC_SPECIES
Si 28.0855 {info['filename']}
ATOMIC_POSITIONS alat
Si 0.00 0.00 0.00
Si 0.25 0.25 0.25
K_POINTS gamma
'''
    (workspace / 'qe.in').write_text(text, encoding='ascii')
    with (workspace / 'qe.out').open('w') as output:
        process = subprocess.run([str(prefix/'bin/mpirun'), '--bind-to', 'none', '-np', '1', str(prefix/'bin/pw.x'), '-in', 'qe.in'],
                                 cwd=workspace, env=env, stdout=output, stderr=subprocess.STDOUT, timeout=150)
    output = (workspace / 'qe.out').read_text(errors='replace')
    assert process.returncode == 0 and 'JOB DONE.' in output and 'convergence has been achieved' in output, output[-5000:]
    energy = re.findall(r'!\s+total energy\s+=\s+([-+0-9.EeDd]+)\s+Ry', output)
    assert energy, output[-5000:]
    result.update(verification='real silicon SCF with MPI', scf_run=True, scf_energy_ry=float(energy[-1].replace('D', 'E')),
                  verification_directory=str(workspace), geometry_convergence_claim=False)
print('PERFUMER_QE_RESULT=' + json.dumps(result), flush=True)
