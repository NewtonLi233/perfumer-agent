"""Preserved known-physics encoding from the original model; no label inputs."""

import json, math
import numpy as np

CHANNEL_CODES = {"scalar": 0, "up": 1, "down": 2, "spinor": 3}

CRYSTAL_CODES = {name: i + 1 for i, name in enumerate(("triclinic", "monoclinic", "orthorhombic", "tetragonal", "trigonal", "hexagonal", "cubic"))}

PHYSICS_ALLOWLIST = {
    "physical_dimensionality": None, "physical_pbc": None, "calculation_pbc": None,
    "electron_count": None, "total_charge_e": None, "dispersion_correction": None,
    "xc_functional": None,
    "occupations": {k: None for k in ("mode", "smearing", "smearing_order", "width_ev")},
    "precision": {k: None for k in ("plane_wave_cutoff_ev", "charge_density_cutoff_ev", "scf_convergence_criterion", "scf_energy_tolerance_ev", "scf_k_mesh", "scf_k_mesh_scheme", "scf_k_offset_fractional")},
    "spin": {k: None for k in ("representation", "spin_orbit", "noncollinear", "initial_configuration", "initial_moments_mu_b", "initial_direction_angles_degrees", "initial_polarization_fraction", "quantization_axis", "total_spin_electron_constraint")},
    "hubbard": {"enabled": None, "method": None, "projector": None, "terms": None},
    "pseudopotentials": {"by_site": None},
    "electrostatics": {k: None for k in ("dipole_correction", "electric_field_ev_per_e_angstrom", "external_field_enabled", "gate_enabled")},
}

PSEUDO_FIELDS = {"has_spin_orbit", "relativity", "type", "valence_electrons", "xc_functional"}

HUBBARD_FIELDS = {"element", "j_ev", "orbital", "principal_quantum_number", "u_effective_ev", "u_ev"}

SITE_SPIN_FIELDS = {"initial_moments_mu_b", "initial_direction_angles_degrees", "initial_polarization_fraction"}

class DataValidationError(ValueError):
    pass

def require(condition, message):
    if not condition:
        raise DataValidationError(message)

def validate_known(value, mask, path="physical_conditions"):
    """Reject contradictory/misaligned evidence, retaining known false and zero."""
    if mask is False:
        require(value is None, f"{path}: known_mask=false requires null")
        return
    if isinstance(value, dict):
        require(mask is True or isinstance(mask, dict), f"{path}: missing parallel known_mask")
        for key, child in value.items():
            if key == "known_mask":
                continue
            validate_known(child, True if mask is True else mask.get(key), f"{path}.{key}")
    elif isinstance(value, list):
        require(mask is True or isinstance(mask, list) and len(mask) == len(value), f"{path}: list known_mask length mismatch")
        for i, child in enumerate(value):
            validate_known(child, True if mask is True else mask[i], f"{path}[{i}]")
    else:
        require(mask is True, f"{path}: missing/invalid boolean known_mask")
        require(value is not None, f"{path}: null cannot be marked known")
        if isinstance(value, (int, float)):
            require(math.isfinite(value), f"{path}: non-finite numeric value")

def _mask_child(mask, key):
    if mask is True:
        return True
    if isinstance(mask, dict):
        return mask.get(key, False)
    if isinstance(mask, list) and isinstance(key, int) and key < len(mask):
        return mask[key]
    return False

def _flatten(value, mask, prefix, dest):
    if isinstance(value, dict):
        # Nested dictionaries require an explicit field allowlist at call sites.
        raise DataValidationError(f"unreviewed dictionary physical feature: {prefix}")
    if isinstance(value, list):
        for i, child in enumerate(value):
            _flatten(child, _mask_child(mask, i), f"{prefix}[{i}]", dest)
    else:
        known = mask is True and value is not None
        dest[prefix] = (value if known else None, known)

def extract_physics(inp):
    """Return global and site-aligned physical leaves; no provenance/results."""
    p = inp["physical_conditions"]
    km = p["known_mask"]
    n = len(inp["structure"]["sites"])
    global_fields, nodes = {}, [{} for _ in range(n)]
    for key, children in PHYSICS_ALLOWLIST.items():
        value, mask = p.get(key), _mask_child(km, key)
        if children is None:
            _flatten(value, mask, key, global_fields)
            continue
        for child in children:
            v = value.get(child) if isinstance(value, dict) else None
            m = _mask_child(mask, child)
            path = f"{key}.{child}"
            if key == "pseudopotentials":
                if v is None:
                    for node in nodes:
                        for field in PSEUDO_FIELDS:
                            _flatten(None, False, f"{path}.{field}", node)
                else:
                    require(len(v) == n, "pseudopotentials.by_site not site-aligned")
                    for i, entry in enumerate(v):
                        for field in PSEUDO_FIELDS:
                            _flatten(entry.get(field), _mask_child(_mask_child(m, i), field), f"{path}.{field}", nodes[i])
            elif key == "spin" and child in SITE_SPIN_FIELDS and isinstance(v, list):
                require(len(v) == n, f"{path}: known per-site values must align with all {n} sites")
                for i in range(n):
                    _flatten(v[i], _mask_child(m, i), path, nodes[i])
            elif key == "hubbard" and child == "terms":
                if v is None:
                    continue
                require(isinstance(v, list), "hubbard.terms must be a list")
                by_site = [[] for _ in nodes]
                for t, term in enumerate(v):
                    tm = _mask_child(m, t)
                    indices = term.get("site_indices")
                    require(isinstance(indices, list), "known Hubbard term needs explicit site_indices")
                    for j, i in enumerate(indices):
                        require(type(i) is int and 0 <= i < n, "invalid Hubbard site index")
                        require(_mask_child(_mask_child(tm, "site_indices"), j) is True, "unknown Hubbard site assignment")
                        by_site[i].append((term, tm))
                for i, entries in enumerate(by_site):
                    entries.sort(key=lambda pair: (str(pair[0].get("orbital")), str(pair[0].get("principal_quantum_number")), json.dumps(pair[0], sort_keys=True)))
                    for t, (term, tm) in enumerate(entries):
                        for field in HUBBARD_FIELDS:
                            _flatten(term.get(field), _mask_child(tm, field), f"hubbard.term[{t}].{field}", nodes[i])
            else:
                _flatten(v, m, path, global_fields)
    return global_fields, nodes

def encode_features(leaves, schema):
    supported = {field["name"] for field in schema["fields"]}
    unseen_known = sorted(key for key, (_, known) in leaves.items() if known and key not in supported)
    require(not unseen_known, "known physical feature shape absent from training schema; cannot silently discard: " + ", ".join(unseen_known[:8]))
    out = np.zeros(schema["dimension"], dtype=np.float32)
    for field in schema["fields"]:
        value, known = leaves.get(field["name"], (None, False))
        offset, width = field["offset"], field["width"]
        out[offset + width - 1] = float(known)
        if not known:
            continue
        if field["kind"] == "categorical":
            vocabulary = field["vocabulary"]
            index = vocabulary.index(value) if value in vocabulary else len(vocabulary)
            out[offset + index] = 1.
        elif isinstance(value, (int, float)):
            out[offset] = (float(value) - field["mean"]) / field["scale"]
        else:
            # Unlike a trained categorical field, this has no categorical/OOV slot.
            raise DataValidationError(f"{field['name']}: categorical value has no training schema evidence; cannot silently discard identity")
    return out

def spin_condition_from_input(inp):
    """Input-only adapter. No output, label shape, or computed magnetism is read.

    The existing geometric protocol and frozen encode_input define channel IDs
    from a known representation. Explicit requested_channels can reorder them.
    Unknown mode requires an explicit caller request; it is never guessed.
    """
    physics = inp["physical_conditions"]
    validate_known(physics, physics["known_mask"])
    spin = physics["spin"]
    km = _mask_child(physics["known_mask"], "spin")
    rep_known = _mask_child(km, "representation") is True
    rep = spin.get("representation") if rep_known else None
    aliases = {"scalar": "scalar", "collinear": "collinear", "spinor": "spinor", "noncollinear": "spinor"}
    require(rep is None or rep in aliases or rep == "unknown", "unsupported known spin representation")
    mode = aliases.get(rep, "unknown")
    known = mode != "unknown"
    ncl_known = _mask_child(km, "noncollinear") is True
    ncl = spin.get("noncollinear") if ncl_known else None
    require(ncl is None or type(ncl) is bool, "noncollinear must be boolean when known")
    if ncl_known and known:
        require(ncl == (mode == "spinor"), "known spin representation/noncollinear contradiction")
    soc_known = _mask_child(km, "spin_orbit") is True
    soc = spin.get("spin_orbit") if soc_known else None
    require(soc is None or type(soc) is bool, "spin_orbit must be boolean when known")
    require(not (soc is True and known and mode != "spinor"), "known SOC requires spinor mode in this protocol")
    q = [float(mode == name) for name in ("scalar", "collinear", "spinor")]
    q += [float(known), float(soc) if soc_known else 0., float(soc_known)]
    request = inp["band_request"]
    canonical = {"scalar": ["scalar"], "collinear": ["up", "down"], "spinor": ["spinor"]}
    explicit = request.get("requested_channels")
    channels = list(explicit) if explicit is not None else canonical.get(mode)
    require(channels is not None, "BLOCKED: unknown spin mode has no explicit input requested_channels")
    require(isinstance(channels, list) and channels and len(channels) == len(set(channels))
            and all(isinstance(c, str) and c in CHANNEL_CODES for c in channels), "unsupported requested channel semantic IDs")
    if known:
        require(set(channels) == set(canonical[mode]), "requested channels contradict known spin mode")
    require("target_kind" in request, "BLOCKED: input band_request.target_kind must explicitly select output reference")
    kind = request["target_kind"]
    require(kind in ("metal_fermi_window", "nonmetal_band_edge"), "unknown input task/reference mode")
    metal = kind == "metal_fermi_window"
    reference = "fermi_zero" if metal else "shared_vbm_zero"
    require(request["energy_reference"] == reference, "input task kind/reference contradiction")
    require(inp.get("target_kind", kind) == kind, "input top-level/request type contradiction")
    k = len(inp["k_geometry"]["kpoints_fractional"])
    require(k > 0, "empty input path")
    return {
        "q_spin": q, "spin_mode": mode, "spin_mode_known": known,
        "soc_value": soc if soc_known else None, "soc_known": soc_known,
        "soc_group": "unknown_soc" if not soc_known else ("known_soc" if soc else "known_no_soc"),
        "channel_ids": channels, "channels": [CHANNEL_CODES[c] for c in channels],
        "channel_semantics_known": known, "channel_request_source": "input.band_request.requested_channels" if explicit is not None else "frozen_input_protocol:input.physical_conditions.spin.representation",
        "kpoints": k, "is_metal": metal, "target_kind": kind, "energy_reference": reference,
        "reference_evaluation_scope": "known_type_conditioned_evaluation",
        "initial_configuration_known": _mask_child(km, "initial_configuration") is True,
        "initial_direction_known": _mask_child(km, "initial_direction_angles_degrees") is True,
    }
