"""Read electronic evidence from the same, verified final QE geometry.

This is an optional bridge for automatic model-input selection, not a QE band
calculation. A gap on the saved SCF mesh is not a global band-gap certificate.
Missing, legacy, malformed or mismatched evidence is deliberately unavailable.
"""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
import re
import xml.etree.ElementTree as ET

import numpy as np
from ase.units import create_units
from structures import fingerprint

_UNITS = create_units('2006')
_BOHR, _HARTREE = _UNITS['Bohr'], 2 * _UNITS['Rydberg']
_MAX_XML = 32 * 1024 * 1024
_ELECTRON_TOLERANCE = .005  # electrons, well below a single-state population


def _file(root, relative, limit):
    if not isinstance(relative, str) or not relative or Path(relative).is_absolute():
        raise ValueError('Expected a workspace-relative artifact.')
    path = (root / relative).resolve(strict=True)
    path.relative_to(root)
    if not path.is_file() or path.stat().st_size > limit:
        raise ValueError('Missing or oversized artifact.')
    return path


def _json(path):
    return json.loads(_read(path, 1024 * 1024).decode('utf-8-sig'))


def _read(path, limit):
    with path.open('rb') as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError('Oversized electronic artifact.')
    return raw


def _number(value):
    result = float(str(value).replace('D', 'E').replace('d', 'e'))
    if not math.isfinite(result):
        raise ValueError('Non-finite electronic evidence.')
    return result


def _array(element, size=None):
    if element is None:
        raise ValueError('Missing electronic array.')
    words = (element.text or '').split()
    if not words or len(words) > 50000 or size is not None and len(words) != size:
        raise ValueError('Invalid electronic array size.')
    declared = element.get('size')
    if declared is not None and int(declared) != len(words):
        raise ValueError('Electronic array length differs from its declaration.')
    return np.array([_number(v) for v in words])


def _boolean(element, name):
    value = element.findtext(name)
    if value not in ('true', 'false'):
        raise ValueError('Unknown spin representation.')
    return value == 'true'


def _same_geometry(xml_structure, structure):
    if xml_structure is None:
        return False
    atoms = xml_structure.findall('atomic_positions/atom')
    if [a.get('name') for a in atoms] != [s['element'] for s in structure['sites']]:
        return False
    cell = np.array([_array(xml_structure.find('cell/' + key), 3) for key in ('a1', 'a2', 'a3')]) * _BOHR
    if not np.allclose(cell, structure['lattice'], atol=1e-5, rtol=1e-8):
        return False
    frac = np.array([_array(a, 3) for a in atoms]) * _BOHR @ np.linalg.inv(cell)
    delta = frac - np.array([s['frac'] for s in structure['sites']])
    pbc = np.array(structure.get('pbc', [True] * 3), dtype=bool)
    delta[:, pbc] -= np.rint(delta[:, pbc])
    return bool(np.max(np.abs(delta @ cell)) <= 1e-5)


def _pseudos(root, folder, output, structure):
    """Copied UPF headers, never atomic numbers or another pseudopotential set."""
    files, by_symbol = [], {}
    for species in output.findall('atomic_species/species'):
        name, filename = species.get('name'), species.findtext('pseudo_file')
        if not filename or Path(filename).name != filename or '/' in filename or '\\' in filename:
            continue
        relative = (folder / 'pseudo' / filename).relative_to(root).as_posix()
        try:
            path = _file(root, relative, 32 * 1024 * 1024)
            raw = _read(path, 32 * 1024 * 1024)
        except (OSError, ValueError):
            continue
        header = raw[:65536].decode('utf-8', errors='replace')
        match = re.search(r'z_valence\s*=\s*[\"\x27]([^\"\x27]+)', header, re.I)
        if match is None:
            match = re.search(r'([0-9.EeDd+-]+)\s+Z\s+valence', header, re.I)
        valence = _number(match.group(1)) if match else None
        if valence is not None and not 0 < valence <= 150:
            raise ValueError('Invalid UPF valence.')
        kind = re.search(r'pseudo_type\s*=\s*[\"\x27]([^\"\x27]+)', header, re.I)
        item = dict(element=name, filename=filename, sha256=hashlib.sha256(raw).hexdigest(),
                    valence_electrons=valence, type=kind.group(1).lower() if kind else None)
        files.append(item)
        by_symbol[name] = item
    valences = [by_symbol.get(s['element'], {}).get('valence_electrons') for s in structure['sites']]
    total = sum(valences) if all(v is not None for v in valences) else None
    return dict(scheme='QE run-specific UPF', files=files, valence_electron_sum=total,
                note='QE UPF valence and core partitions may differ from the VASP PAW inputs used for model training.')


def _conditions(root, band, electron_count, channels, charge, pseudo, structure):
    pc = dict(electron_count=electron_count, spin=dict(representation='scalar' if channels == 1 else 'collinear',
        spin_orbit=False, noncollinear=False), known_mask=dict(electron_count=True,
        spin=dict(representation=True, spin_orbit=True, noncollinear=True)))
    if charge is not None:
        pc['total_charge_e'] = charge
        pc['known_mask']['total_charge_e'] = True
    mode = band.findtext('occupations_kind')
    smearing = band.find('smearing')
    occupations = {}
    if mode:
        occupations['mode'] = mode
    if smearing is not None and smearing.text:
        # Keep QE's actual scheme; mv is not Gaussian or Fermi-Dirac.
        occupations['smearing'] = smearing.text.strip()
        occupations['width_ev'] = _number(smearing.get('degauss')) * _HARTREE
    if occupations:
        pc['occupations'] = occupations
        pc['known_mask']['occupations'] = {k: True for k in occupations}
    precision = {}
    for target, source in [('plane_wave_cutoff_ev', 'input/basis/ecutwfc'),
                           ('charge_density_cutoff_ev', 'input/basis/ecutrho'),
                           ('scf_energy_tolerance_ev', 'input/electron_control/conv_thr')]:
        value = root.findtext(source)
        if value is not None:
            precision[target] = _number(value) * _HARTREE
    if 'scf_energy_tolerance_ev' in precision:
        precision['scf_convergence_criterion'] = 'estimated_scf_energy_error'
    if precision:
        pc['precision'] = precision
        pc['known_mask']['precision'] = {k: True for k in precision}
    by_symbol = {item['element']: item for item in pseudo['files']}
    if all(s['element'] in by_symbol for s in structure['sites']):
        by_site = []
        functional = root.findtext('output/dft/functional')
        for site in structure['sites']:
            info = by_symbol[site['element']]
            item = {k: info[k] for k in ('type', 'valence_electrons') if info[k] is not None}
            if functional:
                item['xc_functional'] = functional.strip()
            by_site.append(item)
        pc['pseudopotentials'] = {'by_site': by_site}
        pc['known_mask']['pseudopotentials'] = {'by_site': [{k: True for k in item} for item in by_site]}
    return pc


def load_qe_band_context(workspace, state, structure):
    """Return bounded, geometry-bound evidence, or None; never launch QE.

    Scalar nonmetal anchors require an integer filling, a positive saved-mesh
    eigenvalue gap, and consistent occupations. Metal anchors use the strict
    number of eigenvalues below EF at Gamma, valid only for a Gamma-first path.
    Collinear metadata is retained without guessing per-channel populations.
    """
    try:
        return _load(workspace, state, structure)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, ET.ParseError, np.linalg.LinAlgError):
        return None


def _load(workspace, state, structure):
    actual_hash = fingerprint(structure)
    if (not isinstance(state, dict) or state.get('schema_version', 0) < 2
            or state.get('converged') is not True or state.get('refinement_run') is not True
            or state.get('engine') != 'Quantum ESPRESSO pw.x' or state.get('output_hash') != actual_hash
            or any(state.get(k) is not True for k in ('qe_ionic_converged', 'qe_job_done'))
            or any(type(state.get(k)) is not int or state[k] != 0 for k in ('qe_returncode', 'qe_runner_returncode'))
            or any(state.get(k) is not False for k in ('qe_cancelled', 'qe_timed_out'))
            or state.get('qe_memory_limit_exceeded', False)):
        return None
    target, force = _number(state['fmax_target_ev_per_A']), _number(state['fmax_final_ev_per_A'])
    if not 0 <= force <= target <= .2 or target == 0:
        return None
    root = Path(workspace).resolve(strict=True)
    artifacts = state['qe_artifacts']
    output_file = _file(root, artifacts['output'], 128 * 1024 * 1024)
    folder = output_file.parent
    if output_file.name != 'qe.out' or folder.parent != root / 'qe':
        return None
    runner_file = _file(root, artifacts['runner'], 1024 * 1024)
    if runner_file != folder / 'runner-status.json':
        return None
    runner = _json(runner_file)
    if (type(runner.get('returncode')) is not int or runner['returncode'] != 0
            or any(runner.get(k, False) for k in ('cancelled', 'timed_out', 'memory_limit_exceeded'))):
        return None
    expected_xml = folder / 'scratch' / 'perfumer.save' / 'data-file-schema.xml'
    xml_file = _file(root, artifacts.get('electronic_structure', expected_xml.relative_to(root).as_posix()), _MAX_XML)
    if xml_file != expected_xml:
        return None
    raw = _read(xml_file, _MAX_XML)
    if b'\x00' in raw or b'<!DOCTYPE' in raw.upper() or b'<!ENTITY' in raw.upper():
        return None
    xml = ET.fromstring(raw)
    if xml.get('Units') != 'Hartree atomic units':
        return None
    output = xml.find('output')
    if (output is None or output.findtext('convergence_info/scf_conv/convergence_achieved') != 'true'
            or output.findtext('convergence_info/opt_conv/convergence_achieved') != 'true'
            or not _same_geometry(output.find('atomic_structure'), structure)):
        return None
    band = output.find('band_structure')
    if band is None or _boolean(band, 'spinorbit') or _boolean(band, 'noncolin'):
        return None
    channels = 2 if _boolean(band, 'lsda') else 1
    nelec = _number(band.findtext('nelec'))
    if not 0 < nelec <= 1000000:
        return None
    charge_text = xml.findtext('input/bands/tot_charge')
    charge = _number(charge_text) if charge_text is not None else None
    pseudo = _pseudos(root, folder, output, structure)
    valence = pseudo['valence_electron_sum']
    if valence is not None and charge is not None and abs(valence - charge - nelec) > 1e-5:
        return None
    result = dict(source='qe_final_xml', verified=True, structure_fingerprint=actual_hash,
        electron_count=nelec, spin_channels=channels, convention=None, occupied_bands=None,
        anchor_kpoint_fractional=None, occupancy_source=None,
        physical_conditions=_conditions(xml, band, nelec, channels, charge, pseudo, structure),
        pseudopotential_provenance=pseudo,
        evidence=dict(xml_path=xml_file.relative_to(root).as_posix(), xml_sha256=hashlib.sha256(raw).hexdigest(),
            units='Hartree atomic units', geometry_verified=True, classification_scope='saved_scf_k_mesh',
            model_physical_gap_verified=False))
    if channels != 1:
        result['evidence']['reason'] = 'collinear_channel_populations_unresolved'
        return result
    nbnd = int(band.findtext('nbnd'))
    records = band.findall('ks_energies')
    if not 1 <= nbnd <= 50000 or not 1 <= len(records) <= 20000 or nbnd * len(records) > 2000000:
        return None
    if int(band.findtext('nks')) != len(records):
        return None
    energies = np.array([_array(k.find('eigenvalues'), nbnd) for k in records])
    occupations = np.array([_array(k.find('occupations'), nbnd) for k in records])
    points = np.array([_array(k.find('k_point'), 3) for k in records])
    weights = np.array([_number(k.find('k_point').get('weight')) for k in records])
    # QE scalar XML occupations are normalized to one; k weights sum to two.
    occupation_electrons = float(np.sum(occupations * weights[:, None]))
    # Saved smearing occupations can differ slightly from the requested nelec
    # (observed in converged QE 7.5 XML). This check detects inconsistent data;
    # it never rounds a fractional electron count into an insulating filling.
    if (np.any(np.diff(energies, axis=1) < -1e-8) or np.any(weights <= 0)
            or abs(weights.sum() - 2) > 1e-5
            or abs(occupation_electrons - nelec) > _ELECTRON_TOLERANCE):
        return None
    ef_text = band.findtext('fermi_energy')
    ef = _number(ef_text) if ef_text is not None else None
    evidence = result['evidence']
    evidence.update(scf_kpoint_count=len(records), computed_band_count=nbnd,
                    fermi_energy_ev=None if ef is None else ef * _HARTREE,
                    occupations_mode=band.findtext('occupations_kind'),
                    electron_count_from_weighted_occupations=occupation_electrons,
                    occupation_electron_tolerance=_ELECTRON_TOLERANCE)
    n = int(round(nelec / 2))
    if abs(nelec / 2 - n) < 1e-6 and 0 < n < nbnd:
        vbm, cbm = float(energies[:, n - 1].max()), float(energies[:, n].min())
        evidence.update(scf_mesh_vbm_ev=vbm * _HARTREE, scf_mesh_cbm_ev=cbm * _HARTREE,
                        scf_mesh_gap_ev=(cbm - vbm) * _HARTREE)
        occupation_split = bool(np.all(occupations[:, :n] > .5) and np.all(occupations[:, n:] < .5))
        if ((cbm - vbm) * _HARTREE > 1e-3 and occupation_split
                and (ef is None or vbm < ef < cbm)):
            result.update(convention='vb', occupied_bands=[n], occupancy_source='integer_filling_and_scf_mesh_gap')
            return result
    # An occupied-state count is not a metal anchor away from the first query k.
    # Only the origin is coordinate-convention independent in the QE XML mesh.
    gamma = np.flatnonzero(np.max(np.abs(points), axis=1) < 1e-10)
    result['convention'] = 'fermi' if ef is not None else None
    if ef is not None and len(gamma) == 1:
        count = int(np.sum(energies[gamma[0]] < ef))
        if count < nbnd:  # if all saved states are occupied, higher ranks are unknown
            result.update(occupied_bands=[count], anchor_kpoint_fractional=[0., 0., 0.],
                          occupancy_source='gamma_eigenvalues_strictly_below_fermi')
            evidence['gamma_mesh_index'] = int(gamma[0])
    if result['occupied_bands'] is None:
        evidence['reason'] = 'gamma_anchor_or_fermi_unavailable'
    return result
