"""Follow a k path written by the user.

Three ways to write a path are understood:

1. Point names:              "Γ-M-K-Γ", "GMKG", "G X W K G L | U W"   ('|' or ';' starts a new segment)
2. Names with coordinates:   "Γ(0,0,0) - M(0.5,0,0) - K(1/3,1/3,0) - Γ(0,0,0)", or bare "(0,0,0) - (0.5,0,0)"
3. A Quantum ESPRESSO block: K_POINTS crystal_b, one "kx ky kz n" row per vertex, an optional name after "!"

Names without coordinates are the standard points of the cell's Bravais lattice; a trailing prime (K') is the
inverse point. Coordinates are fractions of the reciprocal lattice vectors. The band axis keeps the user's names.
"""
from __future__ import annotations
import re
import numpy as np
from structures import path_periodicity

GAMMA = {'Γ', 'G', 'GAMMA', 'γ'}
MAX_POINTS = 400
NUMBER = r'[-+]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][-+]?\d+)?(?:\s*/\s*\d+\.?\d*)?'


def special_points(structure):
    """Named high-symmetry points (path order first) and the lattice point-group operations."""
    from ase.cell import Cell
    from ase.dft.kpoints import parse_path_string
    import spglib
    periodic = path_periodicity(structure)
    lattice = np.asarray(structure['lattice'], np.float64)
    if not any(periodic):
        return {'G': np.zeros(3)}, periodic, [np.eye(3)]
    path = Cell(lattice).bandpath(npoints=10, pbc=periodic)
    order = [name for part in parse_path_string(path.path) for name in part]
    names = list(dict.fromkeys(order + sorted(path.special_points)))
    points = {name: np.asarray(path.special_points[name], np.float64) for name in names}
    symmetry = spglib.get_symmetry((lattice, [[0., 0., 0.]], [1]), symprec=1e-3)
    rotations = [np.asarray(r, np.float64) for r in symmetry['rotations']] if symmetry else [np.eye(3)]
    # Only operations that keep a slab's in-plane directions in the plane.
    keep = [i for i, flag in enumerate(periodic) if not flag]
    rotations = [r for r in rotations if all(abs(abs(r[i, i]) - 1) < 1e-9 for i in keep)]
    return points, periodic, rotations


def label_points(structure, q):
    """Names of the sampled points that are high-symmetry points of the cell, or symmetry copies of them."""
    points, periodic, rotations = special_points(structure)
    mask = np.asarray(periodic, bool)

    def same(k, point):
        delta = np.asarray(k, np.float64) - point
        delta[mask] -= np.round(delta[mask])
        return bool(np.abs(delta).max() < 1e-4)
    labels = {}
    for index, k in enumerate(np.asarray(q, np.float64)):
        name = next((name for name, point in points.items() if same(k, point)), None)
        if name is None:
            name = next((name for name, point in points.items() for r in rotations if same(k, point @ r)), None)
        if name is not None:
            labels.setdefault(name, []).append(index)
    return labels


def explicit_path(structure, kpath_frac, n_kpoints=60):
    """Explicit k points are used as listed, with their high-symmetry points named. One case is different:
    a short list made only of high-symmetry points is the vertices of a path (what a person or a model writes
    as "Γ, M, K, Γ"), and it is sampled along the straight segments between them."""
    q = np.asarray(kpath_frac, dtype=float)
    if q.ndim != 2 or q.shape[1:] != (3,) or not len(q) or not np.isfinite(q).all():
        raise ValueError('kpath_frac must have finite shape [K,3].')
    reciprocal = 2 * np.pi * np.linalg.inv(np.asarray(structure['lattice'], np.float64)).T
    steps = np.linalg.norm(np.diff(q @ reciprocal, axis=0), axis=1)
    named_points = {index for indices in label_points(structure, q).values() for index in indices}
    if 2 <= len(q) < n_kpoints and steps.sum() > 1e-9 and len(named_points) == len(q):
        segments = int(np.count_nonzero(steps > 1e-9))
        total = min(400, max(n_kpoints, 12 * segments + 1))
        sampled = [q[0]]
        for start, end, length in zip(q[:-1], q[1:], steps):
            if length <= 1e-9:
                continue
            count = max(1, int(round(length / steps.sum() * (total - 1))))
            sampled.extend(start + (end - start) * (i / count) for i in range(1, count + 1))
        q = np.asarray(sampled)
        return q, label_points(structure, q), []
    labels = label_points(structure, q)
    named = {index: name for name, indices in labels.items() for index in indices}
    positive = steps[steps > 1e-9]
    typical = float(np.median(positive)) if len(positive) else 0.
    # A jump between two different named points inside a dense list is a discontinuity of the path.
    breaks = [i + 1 for i, step in enumerate(steps) if typical and step > 4 * typical
              and i in named and i + 1 in named and named[i] != named[i + 1]]
    return q, labels, breaks


def auto_kpath_labelled(lattice: np.ndarray, npoints: int = 60, pbc=(True, True, True)):
    """ASE standard high-symmetry path + per-point labels where available."""
    from ase.cell import Cell
    from ase.dft.kpoints import parse_path_string
    cell = Cell(np.asarray(lattice, np.float64))
    bp = cell.bandpath(npoints=npoints, pbc=pbc)
    kpts = np.asarray(bp.kpts, np.float64)
    labels: dict[str, list[int]] = {}
    try:
        # get_linear_kpoint_axis returns the ordered path labels (a LIST, not a
        # dict) + their x positions; special_points has name -> fractional k.
        _x_axis, _X_special, order = bp.get_linear_kpoint_axis()
        for name in dict.fromkeys(order):
            kv = np.asarray(bp.special_points[name], np.float64)
            d = np.linalg.norm(kpts - kv[None, :], axis=1)
            indices = np.where(d < 1e-6)[0].tolist()
            if indices:
                labels[name] = indices
    except Exception:                                          # noqa: BLE001
        pass
    # The path jumps only where its definition has a comma (fcc: "...LK,UX"). ASE's own axis also calls two
    # neighbouring vertices a jump, which is wrong for a short segment sampled without a point in between,
    # so the jumps are located by walking the sampled points through the path's vertices.
    breaks, position = [], 0
    for number, part in enumerate(parse_path_string(bp.path)):
        for order, name in enumerate(part):
            point = np.asarray(bp.special_points[name], np.float64)
            found = next((i for i in range(position, len(kpts)) if np.abs(kpts[i] - point).max() < 1e-6), None)
            if found is None:
                continue
            if number and order == 0:
                breaks.append(found)
            position = found + 1
    steps = np.linalg.norm(np.diff(kpts @ (2 * np.pi * np.linalg.inv(np.asarray(lattice, np.float64)).T), axis=0), axis=1)
    for index in breaks:
        steps[index - 1] = 0.
    return kpts, labels, np.r_[0., np.cumsum(steps)].tolist(), breaks


def _value(text):
    text = text.strip().replace('d', 'e').replace('D', 'e').replace('−', '-')
    if '/' in text:
        top, bottom = text.split('/')
        return float(top) / float(bottom)
    return float(text)


def _name(text):
    """Canonical point name: G for every spelling of gamma, a straight prime, upper-case single letters."""
    text = text.strip().strip('$').replace('\\', '').replace('’', "'").replace('′', "'").replace('`', "'")
    prime = "'" if text.endswith("'") else ''
    base = text.rstrip("'")
    if base.upper() in GAMMA or base in GAMMA:
        return 'G' + prime
    if re.fullmatch(r'[A-Za-z]\d*', base):
        base = base.upper()
    return base + prime


def _coordinates(text):
    try:
        values = [_value(item) for item in re.split(r'[,\s]+', text.strip()) if item]
    except (ValueError, ZeroDivisionError):
        values = []
    if len(values) == 2:
        values.append(0.)
    if len(values) != 3 or not np.isfinite(values).all():
        raise ValueError(f'KPATH: "{text.strip()}" is not a k point; write three fractional coordinates such as (0.5, 0, 0).')
    return values


def _espresso_block(text):
    """Vertices of a K_POINTS crystal_b block: [(name, coordinates, count)], or None for other text."""
    lines = [line.strip() for line in text.replace('\r', '\n').split('\n') if line.strip()]
    header = next((line for line in lines if line.upper().startswith('K_POINTS')), None)
    rows = []
    for line in lines:
        if line is header:
            continue
        body, _, comment = line.partition('!')
        match = re.fullmatch(rf'\s*({NUMBER})\s+({NUMBER})\s+({NUMBER})(?:\s+(\d+(?:\.\d*)?))?\s*([^\W\d_][\w\']*)?\s*', body)
        if match:
            name = comment.strip().split()[0] if comment.strip() else match.group(5)
            rows.append((_name(name) if name else None, [_value(match.group(i)) for i in (1, 2, 3)],
                         int(float(match.group(4))) if match.group(4) is not None else None))
    if header is None and len(rows) < 2:
        return None
    unit = re.sub(r'[{}()]', ' ', header[8:]).strip().lower() if header is not None else 'crystal_b'
    if unit not in ('crystal_b', 'crystal', ''):
        raise ValueError(f'KPATH: K_POINTS {unit} is not a path in fractional coordinates. Give the path as K_POINTS crystal_b, '
                         'as point names (for example Γ-M-K-Γ) or as fractional coordinates.')
    if len(rows) < 2:
        raise ValueError('KPATH: the K_POINTS block needs at least two rows of "kx ky kz n".')
    if unit == 'crystal':
        # A plain list: the fourth column is a weight, and the points are used exactly as listed.
        rows = [(name, coordinates, 1) for name, coordinates, _ in rows]
    return rows


def parse_kpath(text):
    """Segments of vertices [(name or None, coordinates or None, count or None)] from the user's text."""
    if not isinstance(text, str) or not text.strip() or len(text) > 20000:
        raise ValueError('KPATH: the path is empty.')
    block = _espresso_block(text) if ('\n' in text.strip() or 'K_POINTS' in text.upper()) else None
    if block is not None:
        segments, current = [], []
        for name, coordinates, count in block:
            current.append((name, coordinates, count))
            if count == 0:              # pw.x: zero points after this vertex means the path jumps
                segments.append(current)
                current = []
        if current:
            segments.append(current)
        return segments
    stored = []

    def keep(match):
        stored.append(_coordinates(match.group(1)))
        return f' #{len(stored) - 1} '
    text = re.sub(r'[\(\[]([^)\]]*)[\)\]]', keep, text.strip())
    # Outside brackets a comma also starts a new segment (the ASE notation GXWKGL,UW).
    segments = []
    for part in re.split(r'[|;,]', text):
        vertices = []
        tokens = [token for token in re.split(r'(?:->|[-–—→>:\s])+', part) if token]
        index = 0
        while index < len(tokens):
            token = tokens[index]
            if token.startswith('#'):
                vertices.append((None, stored[int(token[1:])], None))
            elif index + 1 < len(tokens) and tokens[index + 1].startswith('#'):
                vertices.append((_name(token), stored[int(tokens[index + 1][1:])], None))
                index += 1
            else:
                compact = token.replace('Γ', 'G')
                if re.fullmatch(r"(?:[A-Z]\d*'?){2,}", compact) and compact.upper() not in GAMMA:
                    vertices.extend((_name(item), None, None) for item in re.findall(r"[A-Z]\d*'?", compact))
                else:
                    vertices.append((_name(token), None, None))
            index += 1
        if vertices:
            segments.append(vertices)
    if not segments:
        raise ValueError('KPATH: no k points were found in the path.')
    return segments


def resolve_kpath(structure, text, n_kpoints=60):
    """Sampled k points, their names, the segment breaks and the vertices of the user's path."""
    points, periodic, _ = special_points(structure)
    reciprocal = 2 * np.pi * np.linalg.inv(np.asarray(structure['lattice'], np.float64)).T

    def available():
        return ', '.join(f"{'Γ' if name == 'G' else name} ({', '.join(f'{v:g}' for v in np.round(point, 4))})" for name, point in points.items())
    segments = []
    for vertices in parse_kpath(text):
        resolved = []
        for name, coordinates, count in vertices:
            if coordinates is None:
                base = name.rstrip("'")
                if base not in points:
                    raise ValueError(f"KPATH: {'Γ' if base == 'G' else base} is not a named high-symmetry point of this cell. "
                                     f'Named points here: {available()}. For another point give its fractional coordinates, '
                                     'for example Q(0.25, 0, 0).')
                coordinates = points[base] * (-1 if name.endswith("'") else 1)
            coordinates = np.asarray(coordinates, np.float64)
            if any(abs(value) > 1e-9 for value, flag in zip(coordinates, structure.get('pbc', [True] * 3)) if not flag):
                raise ValueError('KPATH: this slab is not periodic along its normal; the third coordinate of every k point must be 0.')
            if name is None:
                found = label_points(structure, [coordinates])
                name = next(iter(found), None)
            if resolved and np.allclose(resolved[-1][1], coordinates, atol=1e-9):
                continue
            resolved.append([name, coordinates, count])
        if resolved:
            segments.append(resolved)
    if not segments:
        raise ValueError('KPATH: no k points were found in the path.')
    counted = all(vertex[2] is not None for vertices in segments for vertex in vertices[:-1])
    lengths = [[float(np.linalg.norm((b[1] - a[1]) @ reciprocal)) for a, b in zip(vertices, vertices[1:])] for vertices in segments]
    pieces = sum(len(item) for item in lengths)
    if counted and pieces:
        # The point counts of a pw.x block are kept, scaled down only above the sampling limit.
        counts = [[max(1, vertex[2]) for vertex in vertices[:-1]] for vertices in segments]
        total = sum(sum(item) for item in counts) + len(segments)
        if total > MAX_POINTS:
            counts = [[max(1, int(value * (MAX_POINTS - len(segments)) / total)) for value in item] for item in counts]
    else:
        total = min(MAX_POINTS, max(int(n_kpoints), 12 * pieces + 1))
        whole = sum(sum(item) for item in lengths) or 1.
        counts = [[max(1, int(round(length / whole * (total - len(segments))))) for length in item] for item in lengths]
    q, labels, breaks, summary = [], {}, [], []
    for vertices, numbers in zip(segments, counts):
        if q:
            breaks.append(len(q))
        for index, (name, coordinates, _) in enumerate(vertices):
            if name:
                labels.setdefault(name, []).append(len(q))
            summary.append({'label': 'Γ' if name == 'G' else name, 'frac': [round(float(v), 6) for v in coordinates]})
            q.append(coordinates)
            if index < len(vertices) - 1:
                end = vertices[index + 1][1]
                q.extend(coordinates + (end - coordinates) * (step / numbers[index]) for step in range(1, numbers[index]))
        summary.append(None)
    return np.asarray(q, np.float64), labels, breaks, [item for item in summary[:-1]]
