"""Automatic band-window and energy-reference selection for the band model.

The frozen network still receives its exact fixed-rank contract. This adapter
chooses that request for ordinary structure-only calls, without changing weights.
"""
from copy import deepcopy
import json
import math
from pathlib import Path
import numpy as np
from structures import fingerprint

POLICY_VERSION = 'training-basis-fixed-rank-v2'
ZERO_TOLERANCE_EV = .05
MAX_PILOT_PASSES = 3


def chemical_electrons(structure):
    """Neutral active-shell estimate, explicitly NOT a PAW/UPF valence table."""
    from ase.data import atomic_numbers
    # Main-group ns/np; transition ns/(n-1)d; open f shells retained. Filled
    # inner d/f shells are excluded for later main/transition groups. Different
    # pseudopotentials often expose additional semicore electrons.
    periods = [(1, [1, 2]), (3, list(range(1, 9))), (11, list(range(1, 9))),
        (19, [1, 2] + list(range(3, 13)) + list(range(3, 9))),
        (37, [1, 2] + list(range(3, 13)) + list(range(3, 9))),
        (55, [1, 2] + list(range(3, 18)) + list(range(4, 13)) + list(range(3, 9))),
        (87, [1, 2] + list(range(3, 18)) + list(range(4, 13)) + list(range(3, 9)))]
    table = {start + i: v for start, values in periods for i, v in enumerate(values)}
    table.update({70: 2, 71: 3, 102: 2, 103: 3})  # closed f shells
    by_element = {}
    for site in structure['sites']:
        element = site['element']
        if element not in atomic_numbers or atomic_numbers[element] not in table:
            raise ValueError('Cannot estimate band request for unsupported element: ' + str(element))
        by_element[element] = table[atomic_numbers[element]]
    return float(sum(by_element[s['element']] for s in structure['sites'])), by_element


def assumed_electrons(structure):
    _, by_element = chemical_electrons(structure)
    defaults = json.loads(Path(__file__).with_name('band_valence_defaults.json').read_text(encoding='utf-8'))
    details, covered = {}, 0
    for element in by_element:
        entry = defaults['elements'].get(element)
        if entry is not None:
            value = entry['valence_electrons']
            if not _positive_number(value):
                raise ValueError('Invalid bundled assumed pseudopotential valence count.')
            by_element[element] = float(value)
            details[element] = {'assumed_potential': entry['potential'], 'value': float(value)}
            covered += 1
        else:
            details[element] = {'assumed_potential': None, 'value': by_element[element], 'fallback': 'neutral_active_shell_estimate'}
    source = 'assumed_paw_valence_estimate' if covered else 'neutral_active_shell_estimate'
    return (float(sum(by_element[s['element']] for s in structure['sites'])), by_element, source,
            {'version': defaults['version'], 'sources': defaults['sources'], 'by_element': details})


def _positive_number(value):
    return type(value) in (int, float) and math.isfinite(value) and value > 0


MIN_OCCUPIED = 6           # the model's window always holds six occupied bands


def occupied_bands(structure, physical_conditions=None):
    """Valence electrons in the cell and the occupied bands they fill."""
    pc = physical_conditions if isinstance(physical_conditions, dict) else {}
    known = pc.get('known_mask', {}) if isinstance(pc.get('known_mask', {}), dict) else {}
    if known.get('electron_count') is True and _positive_number(pc.get('electron_count')):
        electrons = float(pc['electron_count'])
    else:
        electrons = assumed_electrons(structure)[0]
        charge = _known_charge(pc) if known.get('total_charge_e') is True else None
        if charge is not None:
            electrons -= charge
    return electrons, int(math.floor(electrons / 2)) if _positive_number(electrons) else 0


def require_six_occupied(structure, physical_conditions=None):
    """The model's window is six occupied plus six empty bands around the gap."""
    electrons, occupied = occupied_bands(structure, physical_conditions)
    if occupied >= MIN_OCCUPIED:
        return electrons, occupied
    from collections import Counter
    counts = Counter(site['element'] for site in structure['sites'])
    formula = ''.join(element + (str(n) if n > 1 else '') for element, n in counts.items())
    raise ValueError(f'BAND_CELL_TOO_SMALL: this {formula} cell has {electrons:g} valence electrons, which fill '
                     f'{occupied} band{"s" if occupied != 1 else ""}. Perfumer-band model predicts the six highest occupied '
                     'and six lowest empty bands, so a cell needs at least 12 valence electrons (six occupied bands). '
                     'No band structure was predicted for this cell. A larger cell built with make_supercell (for example '
                     "repeat [2, 2, 2]) can be predicted; its bands are then shown folded into that cell's Brillouin zone.")


def _known_charge(pc):
    if pc.get('known_mask', {}).get('total_charge_e') is not True:
        return None
    value = pc.get('total_charge_e')
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError('Known physical_conditions.total_charge_e must be finite.')
    return float(value)


def _window(boundaries):
    return [list(range(max(1, int(n) - 5), max(1, int(n) - 5) + 12)) for n in boundaries]


def constraint_reference(structure, electron):
    if electron is None or abs(electron - round(electron)) > 1e-6 or int(round(electron)) % 2:
        return 'fermi', 'Odd or fractional electron count: Fermi level as energy zero.'
    # Elemental metal is a qualitative prior, not a ground-state calculation.
    nonmetal_or_metalloid = set('H He B C N O F Ne Si P S Cl Ar Ge As Se Br Kr Sb Te I Xe At Rn Ts Og'.split())
    species = {s['element'] for s in structure['sites']}
    if len(species) == 1 and next(iter(species)) not in nonmetal_or_metalloid:
        return 'fermi', 'Elemental metal: Fermi level as energy zero.'
    return 'vb', 'Even electron count: valence band maximum as energy zero.'


def boundary_separation(prediction, ranks, resolution):
    electron = resolution['electron_count']['value']
    if electron is None:
        return None
    boundary = int(math.floor(electron / 2))
    occupied, empty = [], []
    for channel, row in zip(np.asarray(prediction), ranks):
        split = boundary - row[0] + 1
        if not 0 < split < 12:
            return None
        occupied.append(float(channel[:, :split].max()))
        empty.append(float(channel[:, split:].min()))
    return min(empty) - max(occupied)


def _geometry_context(context, structure, n_spin, q):
    if context is None:
        return None, None
    if not isinstance(context, dict):
        raise ValueError('Internal band selection context must be an object.')
    if (context.get('source') not in ('training_request_basis', 'internal_electronic_prior') or context.get('verified') is not True
            or context.get('structure_fingerprint') != fingerprint(structure)):
        return None, 'Electronic context for a different geometry was not used.'
    if type(context.get('spin_channels')) is not int or context['spin_channels'] != n_spin:
        return None, 'Electronic context for different spin channels was not used.'
    if not _positive_number(context.get('electron_count')):
        return None, 'Electronic context without a valid electron count was not used.'
    out = deepcopy(context)
    counts = out.get('occupied_bands')
    if counts is not None and (not isinstance(counts, list) or len(counts) != n_spin
            or any(type(x) is not int or x < 0 for x in counts)):
        raise ValueError('Internal occupied_bands must contain one nonnegative integer per channel.')
    if out.get('convention') not in (None, 'vb', 'fermi'):
        raise ValueError('Internal electronic context has an invalid energy reference.')
    if out.get('convention') == 'fermi' and counts is not None:
        anchor = np.asarray(out.get('anchor_kpoint_fractional'), dtype=float)
        delta = np.asarray(q[0], dtype=float) - anchor if anchor.shape == (3,) else None
        if delta is None or not np.isfinite(delta).all() or not np.allclose(delta, np.rint(delta), atol=1e-8, rtol=0):
            out['occupied_bands'] = None
            return out, 'Fermi anchor taken from a first pass of the model.'
    return out, None


def initial_request(structure, q, *, convention=None, requested_band_indices=None,
                    n_spin=None, physical_conditions=None, archived=None, selection_context=None):
    """Resolve preflight inputs without loading weights; retain explicit choices."""
    if archived is not None and not isinstance(archived, dict):
        raise ValueError('Archived band input must be an object.')
    if physical_conditions is not None and not isinstance(physical_conditions, dict):
        raise ValueError('physical_conditions must be an object.')
    user_ranks, user_reference = requested_band_indices is not None, convention is not None
    original = archived.get('band_request', {}) if archived is not None else {}
    if not isinstance(original, dict):
        raise ValueError('band_request must be an object.')
    fixed_archive = original.get('band_axis_semantics') == 'fixed_global_energy_rank'
    stored_ranks = original.get('requested_band_indices') if fixed_archive else None
    stored_reference = {'shared_vbm_zero': 'vb', 'fermi_zero': 'fermi'}.get(original.get('energy_reference'))
    pc = archived.get('physical_conditions', {}) if archived is not None else (physical_conditions if physical_conditions is not None else {})
    if not isinstance(pc, dict) or not isinstance(pc.get('spin', {}), dict) or not isinstance(pc.get('known_mask', {}), dict):
        raise ValueError('physical_conditions, spin, and known_mask must be objects.')
    spin_values = pc.get('spin', {})
    for flag in ('spin_orbit', 'noncollinear'):
        if flag in spin_values and spin_values[flag] is not None and type(spin_values[flag]) is not bool:
            raise ValueError('physical_conditions.spin.' + flag + ' must be boolean or null.')
    if spin_values.get('spin_orbit') is True or spin_values.get('noncollinear') is True:
        raise ValueError('SOC and noncollinear physics are not supported by the frozen band model.')
    caller_charge = _known_charge(pc)
    pc_spin = {'scalar': 1, 'collinear': 2}.get(spin_values.get('representation'))
    internal_prior = None
    qe_evidence = None
    context_rejection = selection_context.get('model_basis_rejection') if isinstance(selection_context,dict) else None
    if isinstance(selection_context,dict):
        qe_evidence = selection_context if selection_context.get('source') == 'qe_final_xml' else selection_context.get('qe_evidence')
        if selection_context.get('source') == 'qe_final_xml':
            selection_context = None  # QE's core partition is not the model's band-index basis.
    has_training_context = (isinstance(selection_context, dict) and selection_context.get('source') == 'training_request_basis'
        and selection_context.get('verified') is True and selection_context.get('structure_fingerprint') == fingerprint(structure))
    if not (user_ranks and user_reference) and not fixed_archive and not has_training_context:
        from electronic_prior import lookup
        estimated = pc.get('electron_count') if pc.get('known_mask', {}).get('electron_count') is True else assumed_electrons(structure)[0]
        internal_prior = lookup(structure, physical_conditions=pc if archived is not None else None,
                                n_spin=n_spin if n_spin is not None else pc_spin, estimated_electrons=estimated, allow_partial=True)
        if internal_prior and not internal_prior.get('formula_prior'):
            selection_context = internal_prior
    if n_spin is None:
        rank_rows = requested_band_indices if user_ranks else stored_ranks
        context_spin = None
        if (isinstance(selection_context, dict) and selection_context.get('source') in ('training_request_basis', 'internal_electronic_prior')
                and selection_context.get('verified') is True
                and selection_context.get('structure_fingerprint') == fingerprint(structure)
                and type(selection_context.get('spin_channels')) is int
                and selection_context['spin_channels'] in (1, 2)):
            context_spin = selection_context['spin_channels']
        n_spin = pc_spin or (len(rank_rows) if isinstance(rank_rows, list) else context_spin or 1)
    if type(n_spin) is not int or n_spin not in (1, 2):
        raise ValueError('n_spin must be integer 1 (scalar) or 2 (up/down).')
    if convention is not None and convention not in ('vb', 'fermi'):
        raise ValueError('convention must be vb or fermi when explicitly supplied.')
    ranks = deepcopy(requested_band_indices if user_ranks else stored_ranks)
    reference = convention if user_reference else stored_reference
    assumptions = [context_rejection] if isinstance(context_rejection,str) and context_rejection else []
    context, context_note = _geometry_context(selection_context, structure, n_spin, q)
    if context_note:
        assumptions.append(context_note)
    condition_conflict=None
    if context and physical_conditions is not None and archived is None:
        from band_target_protocol import incompatible_training_leaves
        conflicts=incompatible_training_leaves(physical_conditions,context.get('training_physical_conditions'))
        if conflicts:
            condition_conflict={'source':context['source'],'field_paths':conflicts,
                'fallback':'training_default_target_plus_explicit_conditions',
                'source_electron_count_retained':False}
            context=None
            internal_prior=None
            assumptions.append('Explicit physical conditions differ from the source template; the band window was selected for the explicit conditions.')
    elif internal_prior and internal_prior.get('formula_prior') and physical_conditions is not None and archived is None:
        from band_target_protocol import incompatible_training_leaves
        conflicts=incompatible_training_leaves(physical_conditions,None)
        if conflicts:
            condition_conflict={'source':'internal_formula_consensus_estimate','field_paths':conflicts,
                'fallback':'training_default_target_plus_explicit_conditions','source_electron_count_retained':False}
            internal_prior=None
            assumptions.append('Energy reference selected for the explicit conditions.')
    if context and caller_charge is not None:
        target_charge = _known_charge(context.get('training_physical_conditions', {}))
        charge_conflict = (abs(caller_charge) > 1e-8 if target_charge is None
                           else abs(caller_charge - target_charge) > 1e-8)
        if charge_conflict:
            context = None
            assumptions.append('Band window selected for the requested charge.')
    electron, source, verified, table, valence_defaults = None, None, False, None, None
    if pc.get('known_mask', {}).get('electron_count') is True:
        if not _positive_number(pc.get('electron_count')):
            raise ValueError('Known physical_conditions.electron_count must be finite and positive.')
        electron, source = float(pc['electron_count']), 'physical_conditions'
        # Caller-supplied conditions are known to the encoder, not independently
        # measured by this adapter.
        if context and abs(electron - context['electron_count']) > 1e-6:
            context = None
            assumptions.append('Requested electron count used.')
    elif context:
        electron, source, verified = float(context['electron_count']), context['source'], True
    if electron is None and (archived is None or ranks is None or reference is None):
        electron, table, source, valence_defaults = assumed_electrons(structure)
        assumptions.append('Electron count from standard PAW valence configurations.')
        if caller_charge is not None:
            electron -= caller_charge
            if not _positive_number(electron):
                raise ValueError('Requested charge leaves no positive estimated model electron count.')
            assumptions.append('Requested charge subtracted from the electron count.')
    boundaries = None
    if context and context.get('occupied_bands') is not None:
        # vb occupation boundary and first-k Fermi count are different quantities.
        if reference is None or reference == context.get('convention'):
            boundaries = list(context['occupied_bands'])
    rank_source = 'explicit' if user_ranks else 'archived_fixed_ranks' if stored_ranks is not None else None
    reference_source = 'explicit' if user_reference else 'archived_reference' if stored_reference else None
    if ranks is None:
        if boundaries is None:
            n = int(math.floor(electron / 2))
            boundaries = [n] * n_spin
            if n_spin == 2:
                assumptions.append('Balanced spin populations in both channels.')
            rank_source = source + '_boundary_estimate'
        else:
            rank_source = context['source']
        ranks = _window(boundaries)
    if reference is None and context and context.get('convention'):
        reference, reference_source = context['convention'], context['source']
    if reference is None and internal_prior and internal_prior.get('formula_prior'):
        reference, reference_source = internal_prior['convention'], 'internal_formula_consensus_estimate'
        assumptions.append('Energy reference taken from records of the same formula.')
    if reference is None:
        reference, reason = constraint_reference(structure, electron)
        reference_source = 'constraint_reference_estimate'
        assumptions.append(reason)
    mode = 'explicit' if user_ranks and user_reference else 'archived' if stored_ranks is not None else 'automatic'
    trusted_sources = ('training_request_basis', 'internal_electronic_prior')
    can_ranks = not user_ranks and stored_ranks is None and rank_source not in trusted_sources
    can_reference = not user_reference and stored_reference is None and reference_source not in trusted_sources
    need_pilot = can_reference or (can_ranks and reference == 'fermi')
    resolution = dict(mode=mode, policy_version=POLICY_VERSION, rank_source=rank_source,
        reference_source=reference_source,
        estimated=bool((rank_source and 'estimate' in rank_source) or 'estimate' in reference_source
                       or rank_source in trusted_sources or reference_source in trusted_sources),
        reference_verified=False,
        occupation_evidence=context['source'] if context else 'unverified',
        electron_count={'value': electron, 'source': source, 'verified': verified, 'meaning':'model_request_basis'},
        boundary_per_channel=boundaries, assumptions=assumptions,
        electron_boundary_per_channel=[int(math.floor(electron / 2))] * n_spin if electron is not None else None,
        provisional=need_pilot, inference_pass_count=0,
        resolution_status='pilot_pending' if need_pilot else 'estimated' if rank_source and 'estimate' in rank_source else 'selected',
        pilot={'required': need_pilot, 'max_passes': MAX_PILOT_PASSES,
               'initial_reference': reference,
               'can_change_ranks': can_ranks, 'can_change_reference': can_reference,
               'zero_tolerance_ev': ZERO_TOLERANCE_EV, 'history': []})
    if table is not None:
        resolution['electron_count']['estimated_electrons_by_element'] = table
        resolution['electron_count']['valence_defaults'] = valence_defaults
        if caller_charge is not None:
            resolution['electron_count']['requested_charge_applied'] = caller_charge
    if condition_conflict is not None:
        resolution['source_condition_conflict']=condition_conflict
    if context:
        resolution['source_evidence'] = {k: deepcopy(context[k]) for k in
            ('source', 'occupancy_source', 'evidence', 'anchor_kpoint_fractional', 'rank_evidence') if k in context}
        if isinstance(context.get('training_physical_conditions'),dict):
            resolution['model_target_conditions'] = deepcopy(context['training_physical_conditions'])
        if context['source'] in trusted_sources:
            resolution['resolution_status'] = 'estimated' if not need_pilot else 'pilot_pending'
            if context.get('rank_evidence') == 'audited_fixed_global_rank_metadata':
                assumptions.append('Band window taken from the source record.')
            elif context.get('rank_evidence') == 'legacy_native_columns_as_rank_estimate':
                assumptions.append('Band window derived from the source record columns.')
            else:
                assumptions.append('Energy reference and electron count from the source record; band window selected from the electron count.')
    elif internal_prior:
        resolution['source_evidence'] = deepcopy(internal_prior['evidence'])
    resolution['model_basis'] = deepcopy(context.get('model_basis')) if context and isinstance(context.get('model_basis'),dict) else {
        'source':source, 'kind':'exact_training_metadata' if context else 'explicit_target_conditions' if source=='physical_conditions' else 'assumed_training_protocol',
        'inheritance_verified':False, 'source_structure_fingerprint':fingerprint(structure),
        'final_structure_fingerprint':fingerprint(structure), 'rank_offset_applied':False}
    if isinstance(qe_evidence,dict):
        resolution['qe_evidence'] = deepcopy(qe_evidence)
        applicable = (qe_evidence.get('source')=='qe_final_xml' and qe_evidence.get('verified') is True
                      and qe_evidence.get('structure_fingerprint')==fingerprint(structure))
        resolution['qe_evidence_applicable_to_geometry'] = applicable
        actual = qe_evidence.get('electron_count') if applicable else None
        differs = _positive_number(actual) and electron is not None and abs(float(actual)-electron)>1e-6
        resolution['basis_comparison'] = {'model_electron_count':electron,'qe_electron_count':actual,
            'electron_count_differs':bool(differs),'compatible':False if differs else None,
            'compatibility':'not_established_across_pseudopotential_protocols','rank_offset_applied':False}
        assumptions.append('Band window follows the model electron count; QE electron counts apply to the relaxation only.')
    update_window_metadata(resolution, ranks)
    return reference, ranks, n_spin, resolution


def update_window_metadata(resolution, ranks):
    resolution['requested_band_indices'] = deepcopy(ranks)
    resolution['window_start_per_channel'] = [r[0] for r in ranks]
    boundaries = resolution.get('boundary_per_channel')
    resolution['clipped_low_rank_window'] = bool(boundaries and any(n < 6 for n in boundaries))
    resolution['estimated_occupied_columns_per_channel'] = (
        [max(0, min(12, n - row[0] + 1)) for n, row in zip(boundaries, ranks)] if boundaries else None)


def pilot_step(prediction, ranks, resolution):
    """Estimate a first-point Fermi anchor; caller enforces a three-pass cap."""
    p = np.asarray(prediction, dtype=float)
    counts = (p[:, 0] < 0).sum(axis=1)
    anchors = [row[0] - 1 + int(m) for row, m in zip(ranks, counts)]
    nominal = resolution.get('electron_boundary_per_channel')
    bounded = [max(0, max(n-2, min(n+2, a))) for a, n in zip(anchors, nominal)] if nominal else anchors
    next_ranks = _window(bounded)
    bracketed = bool(((counts > 0) & (counts < 12)).all())
    # Small cells cannot provide six occupied bands; preserve the lowest window.
    for i, m in enumerate(counts):
        if nominal and nominal[i] < 6:
            next_ranks[i] = list(range(1, 13))
    resolution['pilot']['history'].append(dict(ranks=deepcopy(ranks), below_zero_at_first_k=counts.tolist(),
        estimated_anchor_per_channel=anchors, constrained_boundary_per_channel=bounded, bracketed=bracketed))
    return anchors, next_ranks, bracketed


