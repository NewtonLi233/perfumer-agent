"""Model-visible features. This module may read `x_*` arrays and nothing else.

`periodic_graph` is imported from exp/band2/features.py rather than copied -- it takes a
lattice and fractional coordinates and knows nothing about either drop's schema, and its
integer cell shift T is exactly what a Bloch phase needs. What IS new here is everything
schema-shaped, because the v4 conditions block is organised differently from v3's.

Two rules that the survey in preprocess.py justifies:

**Never a physical default.** An unknown xc_functional filled in as "PBE" would teach the
model that all 333 records were run with PBE. The drop does not say that -- it says
xc_functional is null and known_mask false, while the PSEUDOPOTENTIAL generation functional
is PBE, which is a different quantity. Unknown numerics enter as (0, known=0) pairs and
unknown categoricals as token 0.

**Crystal system is categorical.** The 7 systems get an embedding, never a continuous
column. triclinic=1 and cubic=7 are not six units apart in any meaningful sense, and a
linear layer fed the raw code would be forced to invent that ordering.

The numeric scales below are chosen so a typical value lands near 1, and the two with a
range spanning orders of magnitude go in as log10. electron_count runs 8..1000+ over the
drop and scf tolerance 1e-6..1e-3, so neither is usable raw next to a 0/1 known flag.
"""
from __future__ import annotations

import numpy as np

from exp.band2.features import periodic_graph  # noqa: F401  (re-exported by design)

# Same 82-element table as exp/band2. Every element in this drop is covered; a new one
# would raise rather than silently fold into a shared bucket.
# Element table. Extended from the original 82 as new drops introduce elements: 20260903 added
# Pm (4 sites in 1 material). Extending is the right response rather than dropping the affected
# material -- silently discarding records would bias the dataset in a way nothing downstream
# could see. Appending keeps existing indices stable, so a checkpoint trained before the
# extension still maps elements to the same embedding rows.
ELEMENTS = [
    "H", "Li", "Be", "B", "C", "N", "O", "F", "Na", "Mg", "Al", "Si", "P", "S", "Cl",
    "K", "Ca", "Sc", "Ti", "V", "Cr", "Mn", "Fe", "Co", "Ni", "Cu", "Zn", "Ga", "Ge",
    "As", "Se", "Br", "Rb", "Sr", "Y", "Zr", "Nb", "Mo", "Tc", "Ru", "Rh", "Pd", "Ag",
    "Cd", "In", "Sn", "Sb", "Te", "I", "Cs", "Ba", "La", "Ce", "Pr", "Nd", "Sm", "Eu",
    "Gd", "Tb", "Dy", "Ho", "Er", "Tm", "Yb", "Lu", "Hf", "Ta", "W", "Re", "Os", "Ir",
    "Pt", "Au", "Hg", "Tl", "Pb", "Bi", "Th", "U", "Np", "Pu", "Ac", "Pa",
    "Pm",
    # 20260904 added the noble gases Kr and Xe. Appending keeps every existing index stable,
    # so checkpoints trained before this line still map elements to the same embedding rows.
    "Kr", "Xe",
]
ELEM_INDEX = {e: i for i, e in enumerate(ELEMENTS)}
N_ELEM = len(ELEMENTS)

# Numeric conditions, in vector order, matching preprocess.parse_record's `numeric` list.
# Each contributes TWO input columns downstream: scaled value (zeroed if unknown) and flag.
NUMERIC_FIELDS = (
    "log10_electron_count", "log10_scf_tol_ev", "plane_wave_cutoff_kev",
    "log10_smearing_width_ev", "total_charge_e",
)
N_NUMERIC = len(NUMERIC_FIELDS)

# Categorical conditions -> token count, index 0 always meaning <unknown>. Order matches
# preprocess.parse_record's `set_tokens`.
CATEGORICAL_FIELDS = {
    "crystal_system": 8,        # <unk> + 7 systems
    "hubbard_enabled": 3,       # <unk>, known-off, known-on
    "noncollinear": 3,
    "spin_orbit": 3,
    "spin_representation": 4,   # <unk>, scalar, collinear, noncollinear
    "occupations_mode": 5,      # <unk>, smearing, fixed, tetrahedron, other
    "smearing_kind": 5,         # <unk>, gaussian, fermi, mp, other
    "dispersion_correction": 3,
    # Appended for the pooled metal+semiconductor run. Token 1 = shared_vbm_zero (the VB-5..CB+5
    # semiconductor convention), 2 = fermi_zero (the below_fermi_6..at_or_above_fermi_6 metal
    # convention). A single-convention pool emits a constant token here, so the embedding row
    # is a constant offset and such runs behave exactly as before -- appending keeps every
    # existing categorical index stable, and a checkpoint trained before this line still maps
    # its tokens to the same embeddings.
    "band_convention": 3,       # <unk>, vb (shared_vbm_zero), fermi (fermi_zero)
}
CATEGORICAL_ORDER = tuple(CATEGORICAL_FIELDS)
N_CATEGORICAL = len(CATEGORICAL_ORDER)

# Per-atom scalar channels: Hubbard U (eV, /5 so a 3d transition metal lands near 1) and
# the local packing density, which is what tells a graph encoder whether a site sits in a
# dense or open environment without needing another message-passing round to find out.
N_ATOM_SCALAR = 2


def element_indices(species: list[str]) -> np.ndarray:
    try:
        return np.asarray([ELEM_INDEX[e] for e in species], np.int64)
    except KeyError as exc:
        raise ValueError(f"element outside the 82-element table: {exc}") from exc


def atom_scalars(species: list[str], u_by_site: np.ndarray,
                 lattice: np.ndarray, frac: np.ndarray) -> np.ndarray:
    """(N, 2): Hubbard U / 5 eV, and the cell's atom-number density in atoms/20 A^3."""
    vol = abs(float(np.linalg.det(np.asarray(lattice, np.float64))))
    dens = len(species) / max(vol, 1e-6) * 20.0
    return np.stack([np.asarray(u_by_site, np.float32) / 5.0,
                     np.full(len(species), dens, np.float32)], -1)


def scale_numeric(values: np.ndarray, known: np.ndarray) -> np.ndarray:
    """Raw condition values -> the scaled columns of NUMERIC_FIELDS.

    Unknown entries stay exactly 0.0 so they are indistinguishable from "no contribution"
    in the value channel, and the KNOWN channel is what carries the difference between an
    unknown value and a known zero. A known zero total_charge_e therefore reaches the model
    as (0.0, 1.0), an unknown one as (0.0, 0.0) -- different inputs, as the spec requires.
    """
    v = np.asarray(values, np.float64)
    k = np.asarray(known, np.float64) > 0
    out = np.zeros(len(NUMERIC_FIELDS), np.float32)
    log10 = lambda x: np.log10(max(float(x), 1e-12))
    if k[0]:
        out[0] = log10(v[0]) / 3.0            # electron_count 8..1000 -> ~0.3..1.0
    if k[1]:
        out[1] = (log10(v[1]) + 5.0) / 2.0    # scf tol ~1e-5 -> ~0
    if k[2]:
        out[2] = v[2] / 1000.0                # 520 eV -> 0.52
    if k[3]:
        out[3] = (log10(v[3]) + 3.0) / 2.0    # width 0.001 -> 0, 0.01 -> 0.5
    if k[4]:
        out[4] = v[4]
    return out
