"""Read the geometry of a Quantum ESPRESSO pw.x input for every ibrav.

ASE reads ibrav = 0 only. Lattice vectors follow the pw.x input description
(INPUT_PW, ibrav), with lengths from celldm(1..6) in Bohr or A, B, C, cosAB,
cosAC, cosBC in Angstrom.
"""
from __future__ import annotations
import math
import re
import numpy as np
from ase import Atoms
from ase.data import atomic_numbers
from ase.units import Bohr

CARDS = ('ATOMIC_SPECIES', 'ATOMIC_POSITIONS', 'K_POINTS', 'CELL_PARAMETERS', 'OCCUPATIONS', 'CONSTRAINTS',
         'ATOMIC_VELOCITIES', 'ATOMIC_FORCES', 'ADDITIONAL_K_POINTS', 'SOLVENTS', 'HUBBARD')
ASSIGNMENT = re.compile(r"([A-Za-z_]\w*(?:\(\s*\d+\s*\))?)\s*=\s*('[^']*'|\"[^\"]*\"|[^,\n]+)")


def looks_like_pw_input(text):
    return bool(re.search(r'^\s*&system\b', text, re.I | re.M) and re.search(r'^\s*ATOMIC_POSITIONS\b', text, re.I | re.M))


def _number(text):
    return float(str(text).strip().strip(',').replace('d', 'e').replace('D', 'e'))


def _system(text):
    block = re.search(r'^\s*&system\b(.*?)^\s*/', text, re.I | re.M | re.S)
    if not block:
        raise ValueError('QE_INPUT: the &SYSTEM namelist is missing or not closed with "/".')
    values = {}
    for key, value in ASSIGNMENT.findall(block.group(1)):
        values[re.sub(r'\s+', '', key).lower()] = value.strip().strip('\'"')
    return values


def _cards(text):
    found, name = {}, None
    for line in text.splitlines():
        head = line.strip().split()
        if head and head[0].upper() in CARDS:
            name = head[0].upper()
            option = re.sub(r'[{}()]', ' ', ' '.join(head[1:])).strip().lower()
            found[name] = {'option': option, 'lines': []}
        elif name and line.strip() and not line.lstrip().startswith(('&', '/')):
            found[name]['lines'].append(line.split())
    return found


def lattice_from_ibrav(system):
    """Lattice vectors in Angstrom and alat for ibrav != 0."""
    get = lambda key: _number(system[key]) if key in system else None
    ibrav = int(_number(system['ibrav']))
    dm = [get(f'celldm({i})') for i in range(1, 7)]
    if dm[0] is not None:
        a = dm[0] * Bohr
        b = a * dm[1] if dm[1] is not None else None
        c = a * dm[2] if dm[2] is not None else None
        # celldm(4) is cos(ab), celldm(5) cos(ac); for ibrav 14 they are cos(bc), cos(ac), cos(ab).
        cos_bc, cos_ac, cos_ab = (dm[3], dm[4], dm[5]) if ibrav == 14 else (None, dm[4], dm[3])
    elif get('a') is not None:
        a, b, c = get('a'), get('b'), get('c')
        cos_ab, cos_ac, cos_bc = get('cosab'), get('cosac'), get('cosbc')
    else:
        raise ValueError('QE_INPUT: ibrav is not 0, so celldm(1) or A is required in &SYSTEM.')

    def need(value, name):
        if value is None:
            raise ValueError(f'QE_INPUT: ibrav = {ibrav} requires {name} in &SYSTEM.')
        return value
    if not a > 0:
        raise ValueError('QE_INPUT: the lattice parameter must be positive.')
    if ibrav == 1:
        cell = [[a, 0, 0], [0, a, 0], [0, 0, a]]
    elif ibrav == 2:
        cell = [[-a / 2, 0, a / 2], [0, a / 2, a / 2], [-a / 2, a / 2, 0]]
    elif ibrav == 3:
        cell = [[a / 2, a / 2, a / 2], [-a / 2, a / 2, a / 2], [-a / 2, -a / 2, a / 2]]
    elif ibrav == -3:
        cell = [[-a / 2, a / 2, a / 2], [a / 2, -a / 2, a / 2], [a / 2, a / 2, -a / 2]]
    elif ibrav == 4:
        c = need(c, 'celldm(3) or C')
        cell = [[a, 0, 0], [-a / 2, a * math.sqrt(3) / 2, 0], [0, 0, c]]
    elif ibrav in (5, -5):
        cosine = need(cos_ab, 'celldm(4) or cosAB')
        tx, ty, tz = math.sqrt((1 - cosine) / 2), math.sqrt((1 - cosine) / 6), math.sqrt((1 + 2 * cosine) / 3)
        if ibrav == 5:
            cell = [[a * tx, -a * ty, a * tz], [0, 2 * a * ty, a * tz], [-a * tx, -a * ty, a * tz]]
        else:
            u, v, scale = tz - 2 * math.sqrt(2) * ty, tz + math.sqrt(2) * ty, a / math.sqrt(3)
            cell = [[scale * u, scale * v, scale * v], [scale * v, scale * u, scale * v], [scale * v, scale * v, scale * u]]
    elif ibrav == 6:
        c = need(c, 'celldm(3) or C')
        cell = [[a, 0, 0], [0, a, 0], [0, 0, c]]
    elif ibrav == 7:
        c = need(c, 'celldm(3) or C')
        cell = [[a / 2, -a / 2, c / 2], [a / 2, a / 2, c / 2], [-a / 2, -a / 2, c / 2]]
    elif ibrav in (8, 9, -9, 91, 10, 11):
        b, c = need(b, 'celldm(2) or B'), need(c, 'celldm(3) or C')
        cell = {8: [[a, 0, 0], [0, b, 0], [0, 0, c]],
                9: [[a / 2, b / 2, 0], [-a / 2, b / 2, 0], [0, 0, c]],
                -9: [[a / 2, -b / 2, 0], [a / 2, b / 2, 0], [0, 0, c]],
                91: [[a, 0, 0], [0, b / 2, -c / 2], [0, b / 2, c / 2]],
                10: [[a / 2, 0, c / 2], [a / 2, b / 2, 0], [0, b / 2, c / 2]],
                11: [[a / 2, b / 2, c / 2], [-a / 2, b / 2, c / 2], [-a / 2, -b / 2, c / 2]]}[ibrav]
    elif ibrav in (12, 13):
        b, c, cosine = need(b, 'celldm(2) or B'), need(c, 'celldm(3) or C'), need(cos_ab, 'celldm(4) or cosAB')
        sine = math.sqrt(1 - cosine ** 2)
        cell = ([[a, 0, 0], [b * cosine, b * sine, 0], [0, 0, c]] if ibrav == 12 else
                [[a / 2, 0, -c / 2], [b * cosine, b * sine, 0], [a / 2, 0, c / 2]])
    elif ibrav in (-12, -13):
        b, c, cosine = need(b, 'celldm(2) or B'), need(c, 'celldm(3) or C'), need(cos_ac, 'celldm(5) or cosAC')
        sine = math.sqrt(1 - cosine ** 2)
        cell = ([[a, 0, 0], [0, b, 0], [c * cosine, 0, c * sine]] if ibrav == -12 else
                [[a / 2, b / 2, 0], [-a / 2, b / 2, 0], [c * cosine, 0, c * sine]])
    elif ibrav == 14:
        b, c = need(b, 'celldm(2) or B'), need(c, 'celldm(3) or C')
        ca, cb, cg = need(cos_bc, 'celldm(4) or cosBC'), need(cos_ac, 'celldm(5) or cosAC'), need(cos_ab, 'celldm(6) or cosAB')
        sg = math.sqrt(1 - cg ** 2)
        volume = 1 + 2 * ca * cb * cg - ca ** 2 - cb ** 2 - cg ** 2
        if volume <= 0:
            raise ValueError('QE_INPUT: the three cell angles do not form a cell.')
        cell = [[a, 0, 0], [b * cg, b * sg, 0], [c * cb, c * (ca - cb * cg) / sg, c * math.sqrt(volume) / sg]]
    else:
        raise ValueError(f'QE_INPUT: ibrav = {ibrav} is not a pw.x Bravais lattice index.')
    return np.asarray(cell, float), a


def read_pw_input(text):
    """Atoms of a pw.x input: any ibrav; positions in crystal, angstrom, bohr or alat units."""
    text = text.lstrip('﻿').replace('\r\n', '\n').replace('\r', '\n')
    text = '\n'.join(re.sub(r'[!#].*$', '', line) for line in text.split('\n'))
    system, cards = _system(text), _cards(text)
    if 'ibrav' not in system:
        raise ValueError('QE_INPUT: ibrav is missing in &SYSTEM.')
    if 'ATOMIC_POSITIONS' not in cards:
        raise ValueError('QE_INPUT: the ATOMIC_POSITIONS card is missing.')
    alat = (_number(system['celldm(1)']) * Bohr if 'celldm(1)' in system else _number(system['a']) if 'a' in system else None)
    if int(_number(system['ibrav'])) == 0:
        card = cards.get('CELL_PARAMETERS')
        if not card or len(card['lines']) < 3:
            raise ValueError('QE_INPUT: ibrav = 0 requires a CELL_PARAMETERS card with three vectors.')
        cell = np.asarray([[_number(value) for value in row[:3]] for row in card['lines'][:3]], float)
        unit = card['option'].split('=')[0].strip() or 'alat'
        if unit == 'bohr':
            cell *= Bohr
        elif unit == 'alat':
            if alat is None:
                raise ValueError('QE_INPUT: CELL_PARAMETERS in alat units requires celldm(1) or A.')
            cell *= alat
        elif unit != 'angstrom':
            raise ValueError(f'QE_INPUT: CELL_PARAMETERS unit "{unit}" is not supported.')
        if alat is None:
            alat = float(np.linalg.norm(cell[0]))
    else:
        cell, alat = lattice_from_ibrav(system)
    if abs(np.linalg.det(cell)) < 1e-6:
        raise ValueError('QE_INPUT: the lattice vectors are coplanar.')
    card = cards['ATOMIC_POSITIONS']
    count = int(_number(system['nat'])) if 'nat' in system else len(card['lines'])
    rows = card['lines'][:count]
    if len(rows) < count or not rows:
        raise ValueError(f'QE_INPUT: ATOMIC_POSITIONS lists {len(rows)} atoms, nat = {count}.')
    symbols, coordinates = [], []
    for row in rows:
        label = re.match(r'[A-Za-z]{1,2}', row[0])
        symbol = label.group(0).capitalize() if label else ''
        if symbol not in atomic_numbers and symbol[:1] in atomic_numbers:
            symbol = symbol[:1]
        if symbol not in atomic_numbers or len(row) < 4:
            raise ValueError('QE_INPUT: cannot read the atom line "' + ' '.join(row) + '".')
        symbols.append(symbol)
        coordinates.append([_number(value) for value in row[1:4]])
    coordinates = np.asarray(coordinates, float)
    unit = card['option'] or 'alat'
    if unit == 'crystal':
        positions = coordinates @ cell
    elif unit == 'angstrom':
        positions = coordinates
    elif unit == 'bohr':
        positions = coordinates * Bohr
    elif unit == 'alat':
        positions = coordinates * alat
    else:
        raise ValueError(f'QE_INPUT: ATOMIC_POSITIONS unit "{unit}" is not supported; use crystal, angstrom, bohr or alat.')
    # assume_isolated = '2D' declares a slab that is not periodic along the third vector.
    isolated = system.get('assume_isolated', '').lower()
    return Atoms(symbols, positions=positions, cell=cell, pbc=[True, True, isolated != '2d'])
