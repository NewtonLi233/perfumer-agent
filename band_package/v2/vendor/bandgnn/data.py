"""Strict, indexed crystal/path regression data. Original JSONL is never modified.

No token window, k-point resampling, band truncation or energy recentering is used.
Only the explicit pre-calculation physical allowlist below becomes a feature.
"""
from __future__ import annotations

import hashlib
import json
import math
from collections import OrderedDict
from pathlib import Path

import numpy as np

NONMETAL_BANDS = ["VB-5", "VB-4", "VB-3", "VB-2", "VB-1", "VB0", "CB0", "CB+1", "CB+2", "CB+3", "CB+4", "CB+5"]
METAL_BANDS = [f"below_fermi_{i}" for i in range(6, 0, -1)] + [f"at_or_above_fermi_{i}" for i in range(1, 7)]
CHANNEL_CODES = {"scalar": 0, "up": 1, "down": 2, "spinor": 3}
RANK_SEMANTICS = "energy_rank_at_each_k"
GEOMETRIC_SEMANTICS = "section_anchor_geometric_track"
GEOMETRIC_SECTION_TOLERANCE_INV_ANGSTROM = 1e-7
TARGET_SCHEMAS = {
    RANK_SEMANTICS: ("perfumer-band-v4-model-input-v2", "perfumer-band-v4-model-output-v2"),
    GEOMETRIC_SEMANTICS: ("perfumer-band-model-input-geometric-v1", "perfumer-band-model-output-geometric-v1"),
}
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


def double_parse(raw):
    row = json.loads(raw)
    require(isinstance(row, dict) and list(row) == ["instruction", "input", "output"],
            "outer fields/order must be instruction, input, output")
    require(all(isinstance(row[k], str) for k in row), "all outer fields must be strings")
    inp, out = json.loads(row["input"]), json.loads(row["output"])
    require(isinstance(inp, dict) and isinstance(out, dict), "input/output JSON strings must decode to objects")
    return row, inp, out


def _array(value, shape, name, dtype=float):
    try:
        a = np.asarray(value, dtype=dtype)
    except (TypeError, ValueError) as exc:
        raise DataValidationError(f"{name}: invalid array") from exc
    require(a.shape == shape, f"{name}: shape {a.shape}, expected {shape}")
    if dtype is float:
        require(np.isfinite(a).all(), f"{name}: non-finite values")
    return a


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


def validate_record(inp, out):
    """Return typed arrays and non-fatal advisories; invalid rows never train."""
    from ase.data import atomic_numbers
    structure, kg, request = inp["structure"], inp["k_geometry"], inp["band_request"]
    lattice = _array(structure["lattice"]["matrix"], (3, 3), "lattice")
    require(abs(np.linalg.det(lattice)) > 1e-8, "singular lattice")
    pbc = structure["lattice"]["pbc"]
    require(isinstance(pbc, list) and len(pbc) == 3 and all(type(x) is bool for x in pbc), "pbc must be three booleans")
    sites = structure["sites"]
    require(isinstance(sites, list) and len(sites) > 0, "empty sites")
    abc = _array([s["abc"] for s in sites], (len(sites), 3), "site abc")
    for site in sites:
        require(len(site["species"]) > 0, "empty site species")
        total = 0.0
        for species in site["species"]:
            require(species["element"] in atomic_numbers, "unknown element")
            occu = species["occu"]
            require(isinstance(occu, (int, float)) and math.isfinite(occu) and 0 < occu <= 1 + 1e-6, "invalid occupancy")
            total += occu
        require(total <= 1 + 1e-5, "site total occupancy exceeds one")
    k = len(kg["kpoints_fractional"])
    require(k > 0, "empty k path")
    k_frac = _array(kg["kpoints_fractional"], (k, 3), "kpoints_fractional")
    k_cart = _array(kg["kpoints_cartesian_inv_angstrom"], (k, 3), "kpoints_cartesian")
    reciprocal = _array(kg["reciprocal_lattice_inv_angstrom"], (3, 3), "reciprocal lattice")
    require(np.allclose(lattice @ reciprocal.T, 2 * np.pi * np.eye(3), rtol=2e-5, atol=2e-5), "A B^T != 2pi I")
    require(np.allclose(k_frac @ reciprocal, k_cart, rtol=2e-5, atol=2e-5), "fractional/cartesian k mismatch")
    breaks = kg["path_break_before"]
    require(len(breaks) == k and all(type(x) is bool for x in breaks), "path break mask mismatch")
    segments = kg["segments"]
    allowed = set()
    covered = set()
    for seg in segments:
        a, b = seg["start_index"], seg["end_index"]
        require(type(a) is int and type(b) is int and 0 <= a <= b < k, "invalid segment indices")
        covered.update(range(a, b + 1))
        allowed.update((j, j + 1) for j in range(a, b) if not breaks[j + 1])
    require(len(covered) == k, "segments do not cover every actual k point")
    raw_edges = kg["neighbor_edges"]
    require(isinstance(raw_edges, list) and all(isinstance(e, list) and len(e) == 2 and all(type(v) is int for v in e) for e in raw_edges), "neighbor edge endpoints must be integers [L,2]")
    edges = np.asarray(raw_edges, dtype=np.int64)
    if edges.size == 0:
        edges = edges.reshape(0, 2)
    require(edges.ndim == 2 and edges.shape[1] == 2, "neighbor_edges must be [L,2]")
    for a, b in edges:
        require((min(int(a), int(b)), max(int(a), int(b))) in allowed, "neighbor edge crosses segment/break or is not adjacent")
    require(request["num_valence_bands"] == request["num_conduction_bands"] == 6, "requires 6VB+6CB")
    require(request["sampling_mode"] == "full_actual_path", "only full_actual_path supported")
    semantics = request["band_axis_semantics"]
    require(semantics in TARGET_SCHEMAS and out["band_axis_semantics"] == semantics, "unsupported or inconsistent band axis semantics")
    require((inp.get("schema_version"), out.get("schema_version")) == TARGET_SCHEMAS[semantics], "input/output schema versions contradict band axis semantics")
    geometric = semantics == GEOMETRIC_SEMANTICS
    # The path's break mask also splits consecutive high-symmetry segments at
    # repeated endpoints. Geometric tracks continue across those duplicates.
    # This adapter defines a new connected section only when a flagged break
    # jumps by >1e-7 inverse Angstrom in the given Cartesian coordinates. No
    # reciprocal wrapping, labels, original-band indices or extrema enter it.
    section_starts = [0] + [i for i in range(1, k) if breaks[i] and
                            (not geometric or np.linalg.norm(k_cart[i] - k_cart[i - 1]) > GEOMETRIC_SECTION_TOLERANCE_INV_ANGSTROM)]
    section_ends = section_starts[1:] + [k]
    section_ids = np.zeros(k, dtype=np.int64)
    for section, (start, end) in enumerate(zip(section_starts, section_ends)):
        section_ids[start:end] = section
    if geometric:
        actual_connections = {(min(int(a), int(b)), max(int(a), int(b))) for a, b in edges}
        expected_connections = {(i - 1, i) for i in range(1, k) if not breaks[i]}
        require(actual_connections == expected_connections, "geometric connected sections: path_break_before and neighbor_edges disagree")
    require("target_kind" in request, "input reference mode must be explicit")
    kind = request["target_kind"]
    require(kind in {"metal_fermi_window", "nonmetal_band_edge"}, "unsupported target kind")
    metal = kind == "metal_fermi_window"
    reference = "fermi_zero" if metal else "shared_vbm_zero"
    rule = (("section_start_fermi_anchored_geometric_tracks" if metal else "vbm_cbm_anchored_geometric_tracks")
            if geometric else ("per_k_fermi_centered_energy_rank" if metal else "fixed_full_spectrum_energy_rank"))
    require(request["energy_reference"] == out["energy_reference"] == reference, "inconsistent target energy reference")
    require(out.get("target_kind", kind) == kind, "input/output target kind mismatch")
    require(inp.get("target_kind", kind) == kind, "top-level input/request target kind mismatch")
    require(request.get("selection_rule") == out.get("selection_rule") == rule, "inconsistent selection rule")
    require(out["band_ids"] == (METAL_BANDS if metal else NONMETAL_BANDS), "incorrect band IDs/order")
    context = spin_condition_from_input(inp)
    channels = context["channel_ids"]
    require(out["channel_ids"] == channels, "input-request/output channel order mismatch")
    representation = out["spin_representation"]
    if context["spin_mode_known"]:
        require({"noncollinear": "spinor"}.get(representation, representation) == context["spin_mode"], "input/output spin mismatch")
    physics = inp["physical_conditions"]
    validate_known(physics, physics["known_mask"])
    crystal = structure["crystal_system"]
    validate_known({key: crystal[key] for key in ("category", "code")}, crystal["known_mask"], "crystal_system")
    if crystal["category"] is not None:
        require(crystal["category"] in CRYSTAL_CODES, "unknown crystal-system category")
    if crystal["code"] is not None:
        require(crystal.get("encoding_version") == "crystal-system-v1", "unrecognized crystal-system code encoding")
        require(type(crystal["code"]) is int and 0 <= crystal["code"] <= 6, "crystal-system code must be categorical 0..6")
        if crystal["category"] is not None:
            require(CRYSTAL_CODES[crystal["category"]] == crystal["code"] + 1, "crystal-system category/code mismatch")
    shape = (len(channels), k, 12)
    mask_raw = np.asarray(out["label_valid_mask"])
    require(mask_raw.shape == shape and mask_raw.dtype.kind == "b", "label_valid_mask must be boolean [S,K,12]")
    y = np.asarray(out["eigenvalues_ev"], dtype=float)
    require(y.shape == shape, f"energies shape {y.shape} != {shape}")
    require(np.isfinite(y[mask_raw]).all(), "nonfinite valid energy label")
    require(mask_raw.any(), "record has no valid labels")
    original = out.get("original_band_indices_per_k")
    if original is not None:
        original = np.asarray(original, dtype=float)
        require(original.shape == shape, "original band index shape mismatch")
        require(np.isfinite(original[mask_raw]).all() and np.all(original[mask_raw] == np.floor(original[mask_raw])) and np.all(original[mask_raw] >= 0), "invalid original band indices")
        original = np.where(mask_raw & np.isfinite(original), original, -1).astype(np.int64)
    advisories = []
    pair_mask = mask_raw[..., :-1] & mask_raw[..., 1:]
    violations = int(np.sum((np.diff(y, axis=-1) < -1e-5) & pair_mask))
    if violations and not geometric:
        advisories.append(f"target_sort_violations:{violations}")
    if metal:
        selected_y = y[:, section_starts, :] if geometric else y
        selected_mask = mask_raw[:, section_starts, :] if geometric else mask_raw
        require(np.all(selected_y[..., :6][selected_mask[..., :6]] <= 1e-5) and np.all(selected_y[..., 6:][selected_mask[..., 6:]] >= -1e-5),
                "metal section anchors contradict Fermi-centered selection" if geometric else "metal labels contradict Fermi-centered selection")
        if geometric:
            anchor_pairs = selected_mask[..., :-1] & selected_mask[..., 1:]
            require(not np.any((np.diff(selected_y, axis=-1) < -1e-5) & anchor_pairs), "metal section anchors are not energy ordered")
        if original is None and not geometric:
            advisories.append("metal_original_indices_missing_edge_loss_disabled")
    else:
        vb = y[..., :6][mask_raw[..., :6]]
        if vb.size and abs(float(vb.max())) > 1e-4:
            advisories.append("valid_valence_max_not_zero_may_reflect_masked_extremum")
    return dict(lattice=lattice, reciprocal=reciprocal, abc=abc, k_frac=k_frac, k_cart=k_cart,
                k_edges=edges.T, y=np.where(mask_raw, y, 0.0), label_mask=mask_raw,
                original_indices=original, is_metal=metal, advisories=advisories,
                section_starts=section_starts, section_ends=section_ends, section_ids=section_ids.tolist())


def material_group_hash(structure):
    """Same-cell grouping invariant to site order, translation and rigid rotation.

    This is not a full crystallographic matcher: changed bases/supercells are not
    guaranteed to group, and the report explicitly documents that limitation.
    """
    a = np.asarray(structure["lattice"]["matrix"], dtype=float)
    pbc = np.asarray(structure["lattice"]["pbc"], dtype=bool)
    coords = np.asarray([s["abc"] for s in structure["sites"]], dtype=float)
    species = [tuple(sorted((p["element"], round(float(p["occu"]), 6)) for p in s["species"])) for s in structure["sites"]]
    candidates = []
    # Restrict origin candidates to the lexicographically first species, preserving invariance.
    first = min(species)
    for origin in (coords[i] for i, sp in enumerate(species) if sp == first):
        shifted = coords - origin
        shifted[:, pbc] %= 1.0
        shifted = np.round(shifted, 6)
        shifted[:, pbc] %= 1.0
        candidates.append(tuple(sorted((species[i], tuple(v)) for i, v in enumerate(shifted))))
    canonical = [np.round(a @ a.T, 5).tolist(), pbc.tolist(), min(candidates)]
    return hashlib.sha256(json.dumps(canonical, separators=(",", ":")).encode()).hexdigest()


def split_for_group(group_hash, seed=42):
    value = int(hashlib.sha256(f"{seed}:{group_hash}".encode()).hexdigest()[:16], 16) / 2**64
    return "train" if value < .8 else "val" if value < .9 else "test"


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


class FeatureStats:
    """Online train-only schema and Welford statistics, with categorical one-hot."""
    def __init__(self):
        self.fields = {}

    def update(self, leaves):
        for key, (value, known) in leaves.items():
            s = self.fields.setdefault(key, {"kind": "unknown", "count": 0, "mean": 0., "m2": 0., "values": set()})
            if not known:
                continue
            kind = "categorical" if isinstance(value, str) else "numeric"
            require(s["kind"] in {"unknown", kind}, f"physical feature {key}: inconsistent value type")
            s["kind"] = kind
            s["count"] += 1
            if kind == "categorical":
                s["values"].add(value)
            else:
                delta = float(value) - s["mean"]
                s["mean"] += delta / s["count"]
                s["m2"] += delta * (float(value) - s["mean"])

    def finalize(self):
        result, offset = [], 0
        for key, s in sorted(self.fields.items()):
            d = {"name": key, "kind": s["kind"], "count": s["count"], "offset": offset}
            if s["kind"] == "categorical":
                d["vocabulary"] = sorted(s["values"])
                d["width"] = len(d["vocabulary"]) + 2  # OOV slot and separate known-mask
            else:
                d.update(mean=s["mean"], scale=max(math.sqrt(s["m2"] / max(s["count"], 1)), 1e-8), width=2)
                if s["count"] < 2 or d["scale"] < 1e-6:
                    d["scale"] = 1.0
            offset += d["width"]
            result.append(d)
        return {"dimension": offset, "fields": result}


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


def make_sample(inp, out, schema, cutoff=5.0, validated=None):
    import torch
    from ase import Atoms
    from ase.data import atomic_numbers
    from ase.neighborlist import neighbor_list
    context = spin_condition_from_input(inp)
    data = validate_record(inp, out) if validated is None else validated
    sites = inp["structure"]["sites"]
    z = np.zeros((len(sites), 119), dtype=np.float32)
    for i, site in enumerate(sites):
        for species in site["species"]:
            z[i, atomic_numbers[species["element"]]] += species["occu"]
    atoms = Atoms(numbers=[int(row.argmax()) for row in z], scaled_positions=data["abc"], cell=data["lattice"], pbc=inp["structure"]["lattice"]["pbc"])
    # ASE returns every periodic neighbor inside cutoff, including image shifts.
    i, j, vec, dist = neighbor_list("ijDd", atoms, cutoff, self_interaction=False)
    g, nodes = extract_physics(inp)
    cs = inp["structure"]["crystal_system"]
    cm = cs["known_mask"]
    sample = {
        "z": torch.from_numpy(z), "edge_index": torch.from_numpy(np.stack((i, j))).long(),
        "edge_vec": torch.tensor(vec, dtype=torch.float32), "edge_dist": torch.tensor(dist, dtype=torch.float32),
        "physics": torch.from_numpy(encode_features(g, schema["global"])),
        "node_physics": torch.from_numpy(np.stack([encode_features(node, schema["node"]) for node in nodes])),
        "crystal_system": torch.tensor(CRYSTAL_CODES[cs["category"]] if _mask_child(cm, "category") is True else (cs["code"] + 1 if _mask_child(cm, "code") is True else 0), dtype=torch.long),
        "channels": torch.tensor(context["channels"], dtype=torch.long),
        "is_metal": context["is_metal"], "channel_ids": context["channel_ids"], "band_ids": METAL_BANDS if context["is_metal"] else NONMETAL_BANDS,
        "metadata": {key: out.get(key) for key in ("schema_version", "spin_representation", "energy_reference", "band_axis_semantics", "selection_rule", "target_kind", "original_band_index_basis")},
    }
    if inp["band_request"]["band_axis_semantics"] == GEOMETRIC_SEMANTICS:
        sample["metadata"].update(section_starts=data["section_starts"], section_ends=data["section_ends"],
                                  section_ids=data["section_ids"])
    for key in ("lattice", "reciprocal", "k_frac", "k_cart", "y"):
        sample[key] = torch.tensor(data[key], dtype=torch.float32)
    sample["label_mask"] = torch.tensor(data["label_mask"], dtype=torch.bool)
    sample["k_edges"] = torch.tensor(data["k_edges"], dtype=torch.long)
    sample["path_break_before"] = torch.tensor(inp["k_geometry"]["path_break_before"], dtype=torch.bool)
    if data["original_indices"] is not None:
        sample["original_indices"] = torch.tensor(data["original_indices"], dtype=torch.long)
    return apply_input_context(sample, context)


def encode_input(input_object, feature_schema, cutoff=5.0):
    """Encode inference input without reading any output labels or result fields.

    ``feature_schema`` may be the saved schema dict, JSON file, or artifact directory.
    Requested channels come exclusively from pre-calculation spin representation.
    Internal zero placeholders only reuse strict shape/geometry validation, and are
    removed before returning; they are never supplied to the model as features.
    """
    if not isinstance(feature_schema, dict):
        path = Path(feature_schema)
        if path.is_dir():
            path = path / "feature_schema.json"
        feature_schema = json.loads(path.read_text(encoding="utf-8"))
    inp = input_object
    context = spin_condition_from_input(inp)
    representation = context["spin_mode"]
    channels = context["channel_ids"]
    request = inp["band_request"]
    semantics = request["band_axis_semantics"]
    require(semantics in TARGET_SCHEMAS, "unsupported band axis semantics")
    metal = context["is_metal"]
    k = len(inp["k_geometry"]["kpoints_fractional"])
    shape = (len(channels), k, 12)
    placeholder = {
        "schema_version": TARGET_SCHEMAS[semantics][1], "spin_representation": representation,
        "channel_ids": channels, "band_ids": METAL_BANDS if metal else NONMETAL_BANDS,
        "eigenvalues_ev": np.zeros(shape), "label_valid_mask": np.ones(shape, dtype=bool),
        "energy_reference": request["energy_reference"], "band_axis_semantics": request["band_axis_semantics"],
        "selection_rule": request.get("selection_rule", "per_k_fermi_centered_energy_rank" if metal else "fixed_full_spectrum_energy_rank"),
        "target_kind": request.get("target_kind", "nonmetal_band_edge"),
    }
    sample = make_sample(inp, placeholder, feature_schema, cutoff)
    sample.pop("y")
    sample.pop("label_mask")
    return sample


class IndexedBandDataset:
    def __init__(self, data_path, artifact_dir, split="train", cutoff=5.0, cache_size=8):
        self.data_path, self.artifact_dir = Path(data_path), Path(artifact_dir)
        self.cutoff, self.cache_size = cutoff, cache_size
        self.report = json.loads((self.artifact_dir / "audit_report.json").read_text(encoding="utf-8"))
        require(self.report["completed"] and self.report["error_count"] == 0 and self.report["full_scan"], "audit incomplete, prefix-only, or invalid records; inspect audit_report.json and audit_errors.jsonl")
        stat = self.data_path.stat()
        require(stat.st_size == self.report["file_size_bytes"] and stat.st_mtime_ns == self.report["file_mtime_ns"], "source data changed after audit; rerun audit")
        self.schema = json.loads((self.artifact_dir / "feature_schema.json").read_text(encoding="utf-8"))
        self.normalization = json.loads((self.artifact_dir / "normalization.json").read_text(encoding="utf-8"))
        self.feature_dims = (self.schema["global"]["dimension"], self.schema["node"]["dimension"])
        self.records = []
        with (self.artifact_dir / "records.jsonl").open(encoding="utf-8") as f:
            for line in f:
                r = json.loads(line)
                if split == "all" or r["split"] == split:
                    self.records.append(r)
        self._cache = OrderedDict()

    def __len__(self):
        return len(self.records)

    def encode_input(self, input_object):
        return encode_input(input_object, self.schema, self.cutoff)

    def __getitem__(self, index):
        if index in self._cache:
            self._cache.move_to_end(index)
            return self._cache[index]
        record = self.records[index]
        with self.data_path.open("rb") as f:
            f.seek(record["byte_offset"])
            raw = f.read(record["byte_length"])
        _, inp, out = double_parse(raw)
        sample = make_sample(inp, out, self.schema, self.cutoff)
        sample["record_number"] = record["record_number"]
        if self.cache_size > 0:
            self._cache[index] = sample
            while len(self._cache) > self.cache_size:
                self._cache.popitem(last=False)
        return sample


def collate_materials(samples):
    """A list batch preserves every material's complete S,K axes without padding."""
    return samples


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


def apply_input_context(sample, context):
    """Replace cached historical output-derived routing with input-only evidence."""
    import torch
    sample = dict(sample)
    sample["q_spin"] = torch.tensor(context["q_spin"], dtype=torch.float32)
    sample["channels"] = torch.tensor(context["channels"], dtype=torch.long)
    sample["channel_ids"] = list(context["channel_ids"])
    sample["is_metal"] = bool(context["is_metal"])
    sample["input_k_mask"] = torch.ones(context["kpoints"], dtype=torch.bool)
    sample["input_channel_mask"] = torch.ones(len(context["channels"]), dtype=torch.bool)
    sample["input_valid_mask"] = torch.ones((len(context["channels"]), context["kpoints"]), dtype=torch.bool)
    metadata = dict(sample.get("metadata", {}))
    # Routing metadata is always overwritten from input, never trusted from cache labels.
    metadata.update({key: context[key] for key in ("spin_mode", "spin_mode_known", "soc_value", "soc_known", "channel_semantics_known", "channel_request_source", "target_kind", "energy_reference", "reference_evaluation_scope", "initial_configuration_known", "initial_direction_known")})
    metadata["spin_representation"] = context["spin_mode"]
    metadata["soc_group"] = "unknown_soc" if not context["soc_known"] else ("known_soc" if context["soc_value"] else "known_no_soc")
    for key in ("section_starts", "section_ends", "section_ids", "band_axis_semantics", "selection_rule"):
        if key in context:
            metadata[key] = context[key]
    sample["metadata"] = metadata
    return sample
