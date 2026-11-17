"""Real QE relax, using the local WSL runtime; never silently falls back to ML."""
from __future__ import annotations
import hashlib
import json
import math
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import subprocess
import uuid
import numpy as np
from ase.io import read
from ase.io.espresso import write_espresso_in
from ase.units import create_units
from structures import to_atoms, to_structure, inspect_structure, fingerprint
from atomic_motion import capture_frame

ROOT = Path(__file__).resolve().parent.parent
UNITS = create_units('2006')
RY = UNITS['Rydberg']; BOHR = UNITS['Bohr']

def console_text(data):
    """Text of what the QE launcher wrote. The Linux side writes UTF-8. wsl.exe writes its own messages in
    UTF-16LE when it is too old to honour WSL_UTF8=1, and both can appear in one log, so each line is read in
    the encoding it was written in: a line with a zero byte, or one that is not valid UTF-8, is UTF-16LE."""
    if b'\x00' not in data:
        return data.decode('utf-8-sig', errors='replace')
    text, start, size = [], 2 if data[:2] == b'\xff\xfe' else 0, len(data)
    while start < size:
        newline = data.find(b'\n', start)
        end = size if newline < 0 else newline + 1
        line = data[start:end]
        if b'\x00' not in line:
            try:
                text.append(line.decode('utf-8')); start = end
                continue
            except UnicodeDecodeError:
                pass
        # A UTF-16LE line ends with the two bytes of its own newline; a 0x0A inside a character does not end it.
        end = start
        while end + 1 < size and data[end:end + 2] != b'\n\x00':
            end += 2
        end = min(size, end + 2)
        text.append(data[start:end - (end - start) % 2].decode('utf-16-le', errors='replace')); start = end
    return ''.join(text)

def linux_path(path):
    if os.name != 'nt':
        return str(Path(path).resolve())
    p = PureWindowsPath(str(Path(path).resolve()))
    if not p.drive or len(p.drive) != 2:
        raise ValueError('QE workspaces must be on a local Windows drive.')
    return '/mnt/' + p.drive[0].lower() + '/' + '/'.join(p.parts[1:])

def preflight_pseudopotentials(structure):
    """Check every requested species before spending time on ML relaxation."""
    config_file = Path(os.environ.get('PERFUMER_QE_CONFIG') or ROOT / 'qe-config.json')
    missing_setup = ('QE_NOT_INSTALLED: Quantum ESPRESSO is not set up on this computer, so relax_structure cannot run. '
                     'Install it from Settings > Dependencies and models. Bands can be predicted without relaxation: '
                     'call predict_band_structure with use_relaxed=false.')
    if not config_file.is_file():
        raise ValueError(missing_setup)
    config = json.loads(config_file.read_text(encoding='utf-8-sig'))
    if not Path(str(config.get('pseudo_metadata', ''))).is_file() or not Path(str(config.get('pseudo_directory', ''))).is_dir():
        raise ValueError(missing_setup)
    atoms = to_atoms(structure)
    metadata = json.loads(Path(config['pseudo_metadata']).read_text(encoding='utf-8-sig'))
    species = sorted(set(atoms.get_chemical_symbols()))
    missing = [s for s in species if s not in metadata or not (Path(config['pseudo_directory']) / metadata[s]['filename']).is_file()]
    if missing:
        raise ValueError('No configured QE pseudopotential for: ' + ', '.join(missing))
    for symbol in species:
        info = metadata[symbol]
        source = Path(config['pseudo_directory']) / info['filename']
        if hashlib.md5(source.read_bytes()).hexdigest() != info['md5']:
            raise ValueError(f'SSSP pseudopotential checksum mismatch: {source.name}')
    return config, metadata, species


def relax_qe(structure, workspace, fmax=0.05, cancel_file=None):
    config, metadata, species = preflight_pseudopotentials(structure)
    atoms = to_atoms(structure)
    folder = Path(workspace) / 'qe' / uuid.uuid4().hex[:12]
    folder.mkdir(parents=True)
    (folder / 'pseudo').mkdir(); (folder / 'scratch').mkdir()
    pseudos = {}
    for symbol in species:
        info = metadata[symbol]; src = Path(config['pseudo_directory']) / info['filename']
        if hashlib.md5(src.read_bytes()).hexdigest() != info['md5']:
            raise ValueError(f'SSSP pseudopotential checksum mismatch: {src.name}')
        shutil.copy2(src, folder / 'pseudo' / src.name)
        pseudos[symbol] = src.name
    ecutwfc = max(float(metadata[s]['cutoff_wfc']) for s in species)
    ecutrho = max(float(metadata[s]['cutoff_rho']) for s in species)
    reciprocal = 2 * np.pi * atoms.cell.reciprocal().array
    kgrid = np.maximum(1, np.ceil(np.linalg.norm(reciprocal, axis=1) / config['kspacing_inverse_A']).astype(int))
    isolated = not bool(atoms.pbc[2])
    if isolated:
        inspection = inspect_structure(structure)
        # One layer, or a stack of separate layers (a heterostructure), isolated along z.
        if not inspection['layer_count'] or 'thickness_A' not in inspection or inspection.get('stack_normal_axis', 2) != 2:
            raise ValueError('2D QE input is not a slab of separate layers stacked along z. Prepare the monolayer or build the stack first.')
        if not np.allclose(atoms.cell.array[:2, 2], 0, atol=1e-7) or not np.allclose(atoms.cell.array[2, :2], 0, atol=1e-7):
            raise ValueError('QE 2D isolation requires the slab in the xy plane and c parallel to z.')
        thickness = inspection['thickness_A']
        if atoms.cell[2, 2] <= max(20 * BOHR, 2 * (thickness + 10 * BOHR)):
            raise ValueError('Insufficient vacuum for QE 2D Coulomb isolation.')
        kgrid[2] = 1
    if config.get('soc'):
        raise ValueError('SOC requires a separately configured fully relativistic pseudopotential set; current SSSP defaults are scalar relativistic.')
    from resource_budget import plan_qe
    from ase.data import atomic_numbers
    valences = {}
    for symbol in species:
        source = Path(config['pseudo_directory']) / metadata[symbol]['filename']
        with source.open(encoding='utf-8', errors='replace') as stream:
            header = stream.read(65536)
        match = re.search(r'z_valence\s*=\s*[\"\x27]([^\"\x27]+)', header, re.I)
        if match is None:
            match = re.search(r'([0-9.]+)\s+Z\s+valence', header, re.I)
        valences[symbol] = float(match.group(1).replace('D', 'E').replace('d', 'e')) if match else atomic_numbers[symbol]
    resource_plan = plan_qe(structure, ecutwfc, ecutrho, kgrid,
        sum(valences[s] for s in atoms.get_chemical_symbols()), config['mpi_ranks'])
    system = dict(ecutwfc=ecutwfc, ecutrho=ecutrho, input_dft='PBE', nspin=1,
                  occupations=config['occupations'], smearing=config['smearing'], degauss=config['degauss_ry'])
    if isolated:
        system['assume_isolated'] = '2D'
    input_data = dict(
        control=dict(calculation='relax', prefix='perfumer', pseudo_dir='./pseudo', outdir='./scratch',
                     tprnfor=True, tstress=True, disk_io='nowf', nstep=config['nstep'],
                     forc_conv_thr=float(fmax) / math.sqrt(3) / (RY / BOHR),
                     etot_conv_thr=config['etot_conv_thr_ry'], max_seconds=config['timeout_seconds'] - 20),
        system=system,
        electrons=dict(conv_thr=config['conv_thr_ry'], electron_maxstep=config['electron_maxstep'],
                       mixing_beta=config['mixing_beta']), ions=dict(ion_dynamics='bfgs'))
    with (folder / 'qe.in').open('w', encoding='ascii', newline='\n') as handle:
        write_espresso_in(handle, atoms, input_data=input_data, pseudopotentials=pseudos,
                          kpts=tuple(kgrid.tolist()), crystal_coordinates=True)
    cancel_file = Path(cancel_file or (folder / 'cancel'))
    settings = {**config, 'cancel_file_linux': linux_path(cancel_file), 'kgrid': kgrid.tolist(),
                'ecutwfc_ry': ecutwfc, 'ecutrho_ry': ecutrho, 'pseudopotentials': pseudos,
                'input_data': input_data, 'isolated_2d': isolated}
    settings.update(mpi_ranks=resource_plan['mpi_ranks'], resource_usage_plan=resource_plan,
        memory_budget_bytes=resource_plan['budget_bytes'],
        per_rank_address_limit_bytes=resource_plan['per_rank_address_limit_bytes'])
    (folder / 'run-settings.json').write_text(json.dumps(settings, indent=2), encoding='utf-8')
    helper = Path(__file__).with_name('run_qe_wsl.py')
    command = (['wsl.exe', '-d', config['wsl_distribution'], '--exec', 'python3', linux_path(helper), linux_path(folder)]
               if os.name == 'nt' else ['python3', str(helper), str(folder)])
    try:
        # The output is read as bytes: the Linux side writes UTF-8, wsl.exe writes its own messages (a missing
        # distribution, a stopped service) in UTF-16LE unless it honours WSL_UTF8=1.
        proc = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                env={**os.environ, 'WSL_UTF8': '1'},
                                creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    except OSError as error:
        raise RuntimeError(f'QE_LAUNCH_FAILED: Quantum ESPRESSO could not be started ({command[0]}: {error.strerror or error}). '
                           'Check the installation in Settings > Dependencies and models.') from None
    log_file = folder / 'launcher.log'
    with log_file.open('wb') as log:
        for line in proc.stdout:
            log.write(line); log.flush()
            if line.startswith(b'{"progress":'):
                print(line.decode('utf-8', errors='replace').rstrip(), flush=True)
    returncode = proc.wait()
    # Keep the log as readable UTF-8 text whichever encoding the launcher wrote.
    launcher_output = console_text(log_file.read_bytes())
    log_file.write_text(launcher_output, encoding='utf-8', newline='')
    output = (folder / 'qe.out').read_text(encoding='utf-8', errors='replace') if (folder / 'qe.out').exists() else ''
    status_file = folder / 'runner-status.json'
    runner = json.loads(status_file.read_text()) if status_file.exists() else {}
    frames = []
    try:
        frames = read(str(folder / 'qe.out'), index=':', format='espresso-out')
        frames = [a for a in frames if a.calc and 'forces' in a.calc.results and 'energy' in a.calc.results]
    except Exception as exc:
        runner['parse_error'] = str(exc)
    if (not frames and not runner.get('cancelled') and not runner.get('timed_out') and not runner.get('memory_limit_exceeded')
            and (not status_file.exists() or returncode != 0 or runner.get('returncode') not in (0, None))):
        # pw.x never produced a geometry: this is a start-up failure, not an unconverged relaxation.
        tail = ' '.join(launcher_output[-1200:].split())
        raise RuntimeError('QE_LAUNCH_FAILED: Quantum ESPRESSO stopped before its first ionic step (the WSL distribution, pw.x or '
                           'mpirun did not start, or the first SCF failed). Check the installation in Settings > Dependencies and '
                           'models. Last output: ' + ((output[-600:] + ' ' + tail).strip() or 'none'))
    ionic_converged = bool(re.search(r'bfgs converged in', output, re.I))
    converged = bool(returncode == 0 and runner.get('returncode') == 0 and 'JOB DONE.' in output
                     and ionic_converged
                     and not runner.get('timed_out') and not runner.get('cancelled') and not runner.get('memory_limit_exceeded') and frames)
    trajectory = []
    motion_frames = []
    for index, a in enumerate(frames):
        # Read SinglePointCalculator values before changing PBC: ASE correctly
        # invalidates cached calculator results when the atoms' PBC changes.
        energy = float(a.get_potential_energy())
        max_force = float(np.linalg.norm(a.get_forces(), axis=1).max())
        if not np.isfinite(energy) or not np.isfinite(max_force):
            raise RuntimeError('QE returned non-finite energy or forces; convergence is not verified.')
        if (a.get_chemical_symbols() != atoms.get_chemical_symbols()
                or not np.allclose(a.cell.array, atoms.cell.array, rtol=1e-8, atol=1e-5)):
            raise RuntimeError('QE output does not match the fixed-cell input atom order or cell.')
        # ASE's QE reader defaults to 3D PBC. Restore the actual run's slab PBC
        # before recording or comparing any frame, including intermediate ones.
        a.pbc = atoms.pbc
        trajectory.append(dict(step=index, phase='qe', energy_ev=energy, fmax_ev_per_A=max_force))
        motion_frames.append(capture_frame(a, 'qe', index))
    if trajectory:
        converged = converged and trajectory[-1]['fmax_ev_per_A'] <= fmax
    final = frames[-1] if frames else atoms
    final.pbc = atoms.pbc
    ionic_match = re.search(r'bfgs converged in\s+\d+\s+scf cycles and\s+(\d+)\s+bfgs steps', output, re.I)
    ionic_steps = int(ionic_match.group(1)) if ionic_match else max(0, len(frames) - 1)
    result = dict(engine='Quantum ESPRESSO pw.x', converged=bool(converged),
                  resource_usage_plan=resource_plan,
                  geometry_available=bool(frames), geometry_source='qe_output' if frames else 'input_fallback',
                  job_done='JOB DONE.' in output, ionic_converged=ionic_converged,
                  returncode=returncode, runner=runner,
                  steps=ionic_steps, energy_evaluations=len(frames), trajectory=trajectory,
                  fmax_final_ev_per_A=trajectory[-1]['fmax_ev_per_A'] if trajectory else None,
                  energy_initial_ev=trajectory[0]['energy_ev'] if trajectory else None,
                  energy_final_ev=trajectory[-1]['energy_ev'] if trajectory else None,
                  energy_change_ev=trajectory[-1]['energy_ev'] - trajectory[0]['energy_ev'] if trajectory else None,
                  structure=to_structure(final, name=structure.get('name', 'relaxed'),
                                         metadata={key: structure[key] for key in ('preparation', 'heterostructure') if key in structure} or None),
                  input_hash=fingerprint(structure), output_hash=fingerprint(to_structure(final)),
                  settings={k: settings[k] for k in ['kgrid', 'ecutwfc_ry', 'ecutrho_ry', 'pseudopotentials', 'isolated_2d', 'soc']},
                  method='PBE, scalar relativistic, non-spin-polarized; fixed cell; SSSP 1.3.0 efficiency cutoffs.',
                  artifacts={name: (folder / file).relative_to(workspace).as_posix() for name, file in
                             [('input', 'qe.in'), ('output', 'qe.out'), ('settings', 'run-settings.json'), ('runner', 'runner-status.json')]})
    if not converged:
        result['error'] = ('QE did not reach verified ionic + electronic convergence. See qe.out; band prediction is blocked. '
                           + (output[-1800:] if returncode else ''))
    electronic_file = folder / 'scratch' / 'perfumer.save' / 'data-file-schema.xml'
    if electronic_file.is_file():
        result['artifacts']['electronic_structure'] = electronic_file.relative_to(workspace).as_posix()
    (folder / 'qe-result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    # Full coordinates are returned privately for dedicated trajectory exports;
    # qe-result.json and the eventual tool response never contain these frames.
    result['_internal_motion_frames'] = motion_frames
    return result
