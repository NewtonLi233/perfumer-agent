"""Model-visible features. This module may read `x_*` arrays and nothing else.

Two jobs:

  periodic_graph   the neighbour list, returning the INTEGER cell shift T on every edge as
                   well as the Cartesian vector. T is what makes Bloch-phase message passing
                   possible -- an edge that wraps the cell picks up exp(2*pi*i k.T), and that
                   phase is the only place a k-point can enter a graph encoder in a way that
                   actually varies along the band path. Concatenating three k-coordinates
                   after a global pool does not do this; spec section 3.4 rules it out.

  settings_vector  the pre-calculation DFT settings, as (value*known, known) pairs and
                   categorical tokens with a dedicated <unknown>. Never a physical default:
                   an unknown xc_functional filled in as "PBE" would teach the model that
                   every material in the drop was run with PBE, which is not something the
                   drop says.

WHAT IS ACTUALLY ALIVE ON THIS DROP. Surveyed over all 600 records; most named settings are
single-valued and contribute a constant column, which is worth stating rather than hiding:

  live    electronic_energy_tolerance_ev  85 distinct
          hubbard.enabled                 384 on / 216 off
          magnetism.nspin                 414 / 186
          occupations.sigma_ev            0.001 (580) / 0.01 (20)
          nelec                           240 distinct
          nbnd_calculated                 147 distinct, 54..728  (also the output axis B)

  dead    cutoff_energy_ev 520 everywhere; engine VASP; occupations.mode vasp_ismear;
          smearing 0; noncollinear/spin_orbit False; pbc (T,T,T); dimensionality 3;
          protocol/schema/source single-valued.

  absent  xc_functional, engine_version, scf_kpoints, symmetry, electrostatics,
          atomic_species, site_type_indices, dispersion_correction, ecutwfc_ry, ecutrho_ry,
          z_valence_sequence, total_charge -- null in all 600. They occupy mask=0 columns so
          the same code runs unchanged on a drop where they are populated.

  redundant, kept anyway
          hubbard U is a fixed per-element table (Fe 5.3, Mn 3.9, V 3.25, Cr 3.7, Co 3.32,
          Ni 6.2, W 6.2, Mo 4.38, everything else 0.0), so per-atom U is a deterministic
          function of element x enabled and carries no information the model lacks. It goes
          in as an inductive bias, not as new signal. hubbard.type is always Dudarev when
          enabled and j_ev always 0.0.
          magmom_input is 1.0 on every site of every record -- dead, not a magnetic moment.
          The POTCAR titel is a pure function of element (no element in the drop has two
          variants), so it adds nothing to the element embedding.
"""
from __future__ import annotations

import json

import numpy as np

# Same 82-element table as exp/band/data.py; the 67 elements in this drop are all covered.
ELEMENTS = [
    "H", "Li", "Be", "B", "C", "N", "O", "F", "Na", "Mg", "Al", "Si", "P", "S", "Cl",
    "K", "Ca", "Sc", "Ti", "V", "Cr", "Mn", "Fe", "Co", "Ni", "Cu", "Zn", "Ga", "Ge",
    "As", "Se", "Br", "Rb", "Sr", "Y", "Zr", "Nb", "Mo", "Tc", "Ru", "Rh", "Pd", "Ag",
    "Cd", "In", "Sn", "Sb", "Te", "I", "Cs", "Ba", "La", "Ce", "Pr", "Nd", "Sm", "Eu",
    "Gd", "Tb", "Dy", "Ho", "Er", "Tm", "Yb", "Lu", "Hf", "Ta", "W", "Re", "Os", "Ir",
    "Pt", "Au", "Hg", "Tl", "Pb", "Bi", "Th", "U", "Np", "Pu", "Ac", "Pa",
]
ELEM_INDEX = {e: i for i, e in enumerate(ELEMENTS)}
N_ELEM = len(ELEMENTS)

# Numeric settings, in vector order. Each contributes TWO columns: the scaled value (zeroed
# when unknown) and the known flag. Scales are chosen so a typical value lands near 1.
NUMERIC_FIELDS = (
    "log10_etol_ev", "log10_sigma_ev", "cutoff_energy_kev", "nelec_per_100",
    "nbnd_per_100", "natoms_per_32", "volume_per_atom_per_20", "mean_hubbard_u_ev",
    "ecutwfc_ry_per_100", "ecutrho_ry_per_100", "total_charge",
)
N_NUMERIC = len(NUMERIC_FIELDS)

# Categorical settings -> number of tokens, with <unknown> always at index 0.
CATEGORICAL_FIELDS = {
    "nspin": 3,                   # <unk>, 1, 2
    "hubbard_enabled": 3,         # <unk>, off, on
    "occupations_mode": 3,        # <unk>, vasp_ismear, other
    "engine": 3,                  # <unk>, VASP, other
    "spin_orbit": 3,              # <unk>, off, on
    "noncollinear": 3,            # <unk>, off, on
    "xc_functional": 4,           # <unk>, pbe, pbesol, other   (all <unk> on this drop)
    "dispersion_correction": 3,   # <unk>, none, some           (all <unk> on this drop)
}
CATEGORICAL_ORDER = tuple(CATEGORICAL_FIELDS)
N_CATEGORICAL = len(CATEGORICAL_ORDER)


# --------------------------------------------------------------------------- graph
def periodic_graph(lattice: np.ndarray, frac: np.ndarray, cutoff: float = 6.0,
                   max_neigh: int = 32) -> tuple[np.ndarray, ...]:
    """-> (src, dst, shift, vec): edge endpoints, integer cell shift T, Cartesian vector.

    An edge means "atom `dst` in the periodic image displaced by T is a neighbour of atom
    `src`", with

        vec = (frac[dst] + T - frac[src]) @ lattice,    |vec| < cutoff.

    The image range is derived per lattice direction from the interplanar spacing
    (1 / ||column i of inv(lattice)||) rather than hard-coded to a 3x3x3 block: cells here go
    up to 128 atoms and some are thin enough that a fixed block would silently truncate the
    neighbour list on one axis. `max_neigh` caps the degree by distance, so nothing
    downstream may assume a fixed neighbour count.
    """
    lattice = np.asarray(lattice, np.float64)
    frac = np.asarray(frac, np.float64) % 1.0
    cart = frac @ lattice
    nat = len(cart)

    inv = np.linalg.inv(lattice)                              # columns are reciprocal vecs
    reach = np.ceil(cutoff * np.linalg.norm(inv, axis=0)).astype(int)
    rng = [np.arange(-r, r + 1) for r in np.maximum(reach, 1)]
    T = np.stack(np.meshgrid(*rng, indexing="ij"), -1).reshape(-1, 3).astype(np.float64)
    offsets = T @ lattice                                     # (n_img, 3)

    # d[i, j, m] = cart[j] + offsets[m] - cart[i]
    d = cart[None, :, None, :] + offsets[None, None, :, :] - cart[:, None, None, :]
    r = np.linalg.norm(d, axis=-1)                            # (nat, nat, n_img)
    r[r < 1e-8] = np.inf                                      # drop each atom's own image

    src, dst, shift, vec = [], [], [], []
    n_img = len(offsets)
    for i in range(nat):
        flat = r[i].reshape(-1)
        keep = np.where(flat < cutoff)[0]
        if len(keep):
            # Retain the trained degree cap, but order tied distances by physical
            # Cartesian direction instead of floating-point summation or site
            # enumeration. 1e-8 A bins stabilize exact geometric shells. The
            # production caller also fixes the origin and site order before this
            # graph is constructed; the checkpoint is not gauge invariant itself.
            vectors = d[i].reshape(-1, 3)[keep]
            direction = np.rint(vectors / 1e-8).astype(np.int64)
            shell = np.rint(flat[keep] / 1e-8).astype(np.int64)
            order = np.lexsort((keep // n_img, direction[:, 2], direction[:, 1], direction[:, 0], shell))
            keep = keep[order[:max_neigh]]
        if len(keep) == 0:
            continue
        j, m = keep // n_img, keep % n_img
        src.append(np.full(len(keep), i, np.int64))
        dst.append(j.astype(np.int64))
        shift.append(T[m])
        vec.append(d[i].reshape(-1, 3)[keep])

    if not src:
        # Every atom isolated beyond the cutoff. Keep a legal empty-ish graph rather than
        # crash; the encoder falls back to node features alone for such a material.
        return (np.zeros(0, np.int64), np.zeros(0, np.int64),
                np.zeros((0, 3), np.float64), np.zeros((0, 3), np.float64))
    return (np.concatenate(src), np.concatenate(dst),
            np.concatenate(shift), np.concatenate(vec))


def atom_features(species: list[str], settings: dict) -> tuple[np.ndarray, np.ndarray]:
    """-> (z_index (nat,) int64, per-atom scalars (nat, 2)).

    Per-atom scalars are the Hubbard U and J in eV, zero when Hubbard is off. Redundant with
    (element, hubbard_enabled) on this drop -- see the module docstring -- but supplying the
    table directly saves the model from memorising it.
    """
    z = np.array([ELEM_INDEX[s] for s in species], np.int64)
    hub = settings["dft_settings"]["hubbard"]
    u = np.zeros(len(species), np.float64)
    j = np.zeros(len(species), np.float64)
    if hub.get("enabled") and hub.get("provider_hubbards"):
        table = hub["provider_hubbards"]
        u = np.array([float(table.get(s, 0.0)) for s in species], np.float64)
        jv = hub.get("j_ev") or []
        if jv:
            j[:] = float(np.mean(jv))          # always 0.0 here; kept for other drops
    return z, np.stack([u, j], -1)


# --------------------------------------------------------------------------- settings
def _num(value, scale: float = 1.0, log: bool = False) -> tuple[float, float]:
    """-> (scaled value or 0.0, known flag). Unknown never becomes a physical default."""
    if value is None:
        return 0.0, 0.0
    v = float(value)
    if log:
        if v <= 0.0:
            return 0.0, 0.0
        return float(np.log10(v)) / scale, 1.0
    return v / scale, 1.0


def _cat(value, mapping: dict) -> int:
    """-> token index; 0 (<unknown>) for None and for anything outside the mapping."""
    if value is None:
        return 0
    return mapping.get(value, len(mapping) + 1 if mapping else 0)


def settings_vector(settings: dict, natoms: int, volume: float
                    ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """-> (values (N_NUMERIC,), known (N_NUMERIC,), tokens (N_CATEGORICAL,) int64).

    `settings` is the parsed `common_dft_input` blob. `natoms` and `volume` come from the
    structure, are always known, and are here rather than in the graph because they are what
    the settings have to be read against -- nbnd and nelec mean different things at 8 atoms
    and at 128.
    """
    ds = settings["dft_settings"]
    ec = settings.get("electron_count") or {}
    hub = ds["hubbard"]

    u_mean = None
    if hub.get("enabled") and hub.get("u_ev"):
        u_mean = float(np.mean(hub["u_ev"]))

    pairs = [
        _num((ds.get("convergence") or {}).get("electronic_energy_tolerance_ev"),
             scale=5.0, log=True),
        _num((ds.get("occupations") or {}).get("sigma_ev"), scale=3.0, log=True),
        _num(ds.get("cutoff_energy_ev"), scale=1000.0),
        _num(ec.get("nelec"), scale=100.0),
        _num(settings.get("nbnd_calculated"), scale=100.0),
        _num(natoms, scale=32.0),
        _num(volume / max(natoms, 1), scale=20.0),
        _num(u_mean, scale=1.0),
        _num(ds.get("ecutwfc_ry"), scale=100.0),
        _num(ds.get("ecutrho_ry"), scale=100.0),
        _num(ec.get("total_charge"), scale=1.0),
    ]
    values = np.array([p[0] for p in pairs], np.float32)
    known = np.array([p[1] for p in pairs], np.float32)
    if len(values) != N_NUMERIC:
        raise AssertionError(f"{len(values)} numeric features, expected {N_NUMERIC}")

    mag = ds.get("magnetism") or {}
    xc = ds.get("xc_functional")
    tokens = np.array([
        _cat(mag.get("nspin"), {1: 1, 2: 2}),
        _cat(hub.get("enabled"), {False: 1, True: 2}),
        _cat((ds.get("occupations") or {}).get("mode"), {"vasp_ismear": 1}),
        _cat(settings.get("engine"), {"VASP": 1}),
        _cat(ds.get("spin_orbit"), {False: 1, True: 2}),
        _cat(ds.get("noncollinear"), {False: 1, True: 2}),
        _cat(str(xc).lower() if xc is not None else None, {"pbe": 1, "pbesol": 2}),
        _cat(ds.get("dispersion_correction"), {"none": 1}),
    ], np.int64)
    if len(tokens) != N_CATEGORICAL:
        raise AssertionError(f"{len(tokens)} categoricals, expected {N_CATEGORICAL}")
    for n, (name, size) in zip(tokens, CATEGORICAL_FIELDS.items()):
        if not 0 <= n < size:
            raise AssertionError(f"{name} token {n} outside [0, {size})")
    return values, known, tokens


def parse_settings(settings_json: str) -> dict:
    """The npz stores the settings blob as JSON text; this is the only place it is parsed."""
    return json.loads(settings_json)


def structure_text(species: list[str], lattice: np.ndarray, frac: np.ndarray,
                   settings: dict) -> str:
    """The serialisation the LLM arm reads. Same information as the graph arm, in words.

    Only fields the survey found alive are written out, plus the ones that define the output
    shape. Listing the dead constants would spend context on tokens identical in all 600
    records. No k-point appears here: the text is encoded once per material and k enters
    afterwards through Fourier features, which is precisely the weakness this arm exists to
    measure against the Bloch encoder.
    """
    ds = settings["dft_settings"]
    ec = settings.get("electron_count") or {}
    hub = ds["hubbard"]
    counts: dict[str, int] = {}
    for s in species:
        counts[s] = counts.get(s, 0) + 1
    formula = "".join(f"{e}{n}" for e, n in sorted(counts.items()))

    lines = [f"Formula: {formula}", "Lattice vectors (Ang):"]
    for name, row in zip("abc", lattice):
        lines.append(f"  {name}: [{row[0]:.4f}, {row[1]:.4f}, {row[2]:.4f}]")
    lines.append("Atomic positions (fractional):")
    for s, f in zip(species, frac):
        lines.append(f"  {s}: {f[0]:.4f} {f[1]:.4f} {f[2]:.4f}")

    u = hub.get("provider_hubbards") or {}
    lines += [
        "DFT settings:",
        f"  spin channels: {(ds.get('magnetism') or {}).get('nspin')}",
        f"  electrons: {ec.get('nelec')}",
        f"  bands computed: {settings.get('nbnd_calculated')}",
        f"  smearing sigma (eV): {(ds.get('occupations') or {}).get('sigma_ev')}",
        "  energy tolerance (eV): "
        f"{(ds.get('convergence') or {}).get('electronic_energy_tolerance_ev')}",
        f"  Hubbard: {'on' if hub.get('enabled') else 'off'}"
        + (f" ({', '.join(f'{e} U={v}' for e, v in sorted(u.items()) if v)})"
           if hub.get("enabled") and any(u.values()) else ""),
    ]
    return "\n".join(lines)
