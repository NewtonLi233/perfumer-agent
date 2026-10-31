"""Build a compact metadata derivative; never store spectra, reference energies or geometries."""
import argparse
from collections import Counter, defaultdict
from contextlib import nullcontext
import hashlib
import json
from pathlib import Path
import sqlite3
import struct
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
from electronic_prior import SCHEMA, canonical, digest, geometry_key, formula_key, pseudo_group
from training_condition_templates import pack_training_conditions, PROJECTION_VERSION


def fixed_rank_starts(inp, out, spin, q):
    """Audit declared fixed global ranks; never infer them from native columns."""
    br=inp['band_request']
    if br.get('band_axis_semantics') == 'fixed_global_energy_rank':
        ranks=br.get('requested_band_indices')
        if not isinstance(ranks,list) or len(ranks)!=spin:
            raise ValueError('invalid_fixed_rank_shape')
        if out.get('requested_band_indices') not in (None,ranks):
            raise ValueError('conflicting_fixed_rank_alias')
        starts=[]
        for row in ranks:
            if (not isinstance(row,list) or len(row)!=12 or any(type(n)is not int or n<1 for n in row)
                    or any(b!=a+1 for a,b in zip(row,row[1:]))):
                raise ValueError('invalid_fixed_rank_window')
            starts.append(row[0])
        return starts
    if br.get('band_axis_semantics') != 'fixed_full_path_energy_rank_index':
        return None
    basis='zero_based_full_spectrum_energy_rank'
    ranks=out.get('fixed_energy_rank_indices_per_channel')
    if (inp.get('schema_version')!='perfumer-band-model-input-fixed-index-v1'
            or out.get('schema_version')!='perfumer-band-model-output-fixed-index-v1'
            or out.get('band_axis_semantics')!='fixed_full_path_energy_rank_index'
            or out.get('fixed_energy_rank_index_basis')!=basis or out.get('fixed_band_index_basis')!=basis
            or out.get('full_sorting_permutation_source')!='authenticated_raw.sorting_permutation_original_index'
            or not isinstance(ranks,list) or len(ranks)!=spin or out.get('fixed_band_indices_per_channel')!=ranks):
        raise ValueError('unaudited_fixed_rank_metadata')
    numbers=out.get('fixed_band_numbers_one_based_per_channel')
    totals=out.get('full_spectrum_band_counts_per_channel')
    if not isinstance(numbers,list) or len(numbers)!=spin or not isinstance(totals,list) or len(totals)!=spin:
        raise ValueError('invalid_fixed_rank_alias')
    params=br.get('selection_parameters',{})
    if params.get('reanchor_at_path_breaks') is not False:
        raise ValueError('fixed_ranks_reanchor')
    metal=br['energy_reference']=='fermi_zero'
    rule='first_k_fermi_6_plus_6_fixed_full_path_indices' if metal else 'occupied_empty_boundary_6_plus_6_fixed_full_path_indices'
    if br.get('selection_rule')!=rule or out.get('selection_rule')!=rule:
        raise ValueError('fixed_rank_selection_rule')
    if metal:
        boundaries=params.get('anchor_below_fermi_count_per_channel')
        if params.get('anchor_kpoint_index_zero_based')!=0 or params.get('anchor_kpoint_fractional')!=q[0]:
            raise ValueError('fixed_rank_anchor_mismatch')
    else:
        boundaries=params.get('occupied_band_count_per_channel')
        if params.get('occupation_boundary_verified_at_all_kpoints') is not True or not params.get('occupation_evidence_method'):
            raise ValueError('unverified_fixed_occupation_boundary')
    if not isinstance(boundaries,list) or len(boundaries)!=spin:
        raise ValueError('missing_fixed_rank_boundary')
    starts=[]
    for row, one, total, boundary in zip(ranks,numbers,totals,boundaries):
        if (not isinstance(row,list) or len(row)!=12 or any(type(n)is not int or n<0 for n in row)
                or any(b!=a+1 for a,b in zip(row,row[1:])) or one!=[n+1 for n in row]
                or type(total)is not int or row[-1]>=total or type(boundary)is not int
                or row!=list(range(boundary-6,boundary+6))):
            raise ValueError('invalid_fixed_rank_window')
        starts.append(row[0]+1)
    original=out.get('original_band_indices_per_k')
    if original!=out.get('selected_sorting_permutation_original_index'):
        raise ValueError('source_sorting_provenance_mismatch')
    return starts


def extract_record(record):
    inp = json.loads(record['input']) if isinstance(record['input'], str) else record['input']
    out = json.loads(record['output']) if isinstance(record['output'], str) else record['output']
    pc, br = inp['physical_conditions'], inp['band_request']
    spin = {'scalar': 1, 'collinear': 2}.get(pc['spin']['representation'])
    ne = pc.get('electron_count')
    if (spin is None or pc['spin'].get('spin_orbit') is not False or pc['spin'].get('noncollinear') is not False
            or pc.get('known_mask', {}).get('electron_count') is not True or type(ne) not in (int,float) or ne <= 0):
        raise ValueError('unsupported_or_unknown_physics')
    ref = {'shared_vbm_zero': 0, 'fermi_zero': 1}.get(br.get('energy_reference'))
    if ref is None or out.get('energy_reference') != br['energy_reference']:
        raise ValueError('reference_mismatch')
    q = inp['k_geometry']['kpoints_fractional']
    if not q or len(q[0]) != 3:
        raise ValueError('missing_anchor')
    starts, stable, rank_kind = [], True, 0
    indices, masks = out.get('original_band_indices_per_k', []), out.get('label_valid_mask', [])
    native_basis = out.get('original_band_index_basis') == 'zero_based_column_in_energies_ev'
    fixed=fixed_rank_starts(inp,out,spin,q)
    if fixed is not None:
        starts,rank_kind=fixed,2
        stable=bool(len(indices)==spin and all(channel and all(row==channel[0] for row in channel) for channel in indices))
    else:
        for channel in range(spin):
            first = indices[channel][0] if native_basis and len(indices) == spin and indices[channel] else []
            valid = (len(first) == 12 and all(type(v) is int and v >= 0 for v in first)
                     and all(b == a+1 for a,b in zip(first,first[1:]))
                     and len(masks) == spin and len(masks[channel][0]) == 12
                     and all(v is True for v in masks[channel][0]))
            starts.append(first[0]+1 if valid else None)
            stable = stable and valid and all(row == first for row in indices[channel])
        rank_kind=1 if all(v is not None for v in starts) else 0
    while len(starts) < 2:
        starts.append(None)
    geometry, conditions = geometry_key(inp['structure']), digest(pc)
    row = (geometry, conditions, float(ne), spin, ref, starts[0], starts[1],
           struct.pack('<3d', *q[0]), digest(inp['k_geometry']), int(stable),rank_kind)
    fkey, divisor = formula_key(inp['structure'])
    group = pseudo_group(inp['structure'], pc)
    aggregate = (fkey, group, float(ne)/divisor, ref) if group is not None else None
    return row, aggregate


def build(source, index, output, expected_source=None, expected_index=None, expected_records=None):
    output.mkdir(parents=True, exist_ok=True)
    database = output / 'decisions.sqlite3'
    if database.exists() or (output/'manifest.json').exists():
        raise ValueError('Output already exists; build into a new directory.')
    index_sha=None
    if index is not None:
        with index.open('rb') as f:
            index_sha = hashlib.file_digest(f,'sha256').hexdigest()
    if expected_index and index_sha != expected_index:
        raise ValueError('Source index digest mismatch.')
    con = sqlite3.connect(database)
    con.executescript('''PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;
      CREATE TABLE samples(geometry BLOB NOT NULL, conditions BLOB NOT NULL, record_id INTEGER NOT NULL,
        ne REAL NOT NULL, spin INTEGER NOT NULL, reference INTEGER NOT NULL, start_up INTEGER, start_down INTEGER,
        anchor BLOB NOT NULL, path BLOB NOT NULL, stable INTEGER NOT NULL,rank_kind INTEGER NOT NULL,
        PRIMARY KEY(geometry,conditions,record_id)) WITHOUT ROWID;
      CREATE TABLE formula_priors(formula BLOB NOT NULL,pseudo BLOB NOT NULL,ne_per_formula REAL NOT NULL,
        reference INTEGER NOT NULL,records INTEGER NOT NULL,PRIMARY KEY(formula,pseudo,ne_per_formula)) WITHOUT ROWID;
      CREATE TABLE training_conditions(conditions BLOB PRIMARY KEY,pc_zlib BLOB NOT NULL,
        pc_sha256 BLOB NOT NULL,projection_version TEXT NOT NULL,projection_json TEXT NOT NULL);''')
    sha, errors, stats, aggregates = hashlib.sha256(), Counter(), Counter(), defaultdict(lambda:defaultdict(set))
    handled_conditions, template_errors, template_stats = set(), Counter(), Counter()
    offset, started, processed = 0, time.monotonic(), 0
    with source.open('rb') as raw, (index.open(encoding='utf-8') if index is not None else nullcontext()) as offsets:
        for number, line in enumerate(raw, 1):
            if offsets is not None:
                indexed_line = offsets.readline()
                if not indexed_line:
                    raise ValueError('Source has more rows than its index.')
                meta = json.loads(indexed_line)
                if (meta.get('record_number',meta.get('merged_line')) != number
                        or meta.get('byte_offset',meta.get('merged_offset')) != offset
                        or meta.get('byte_length',meta.get('merged_bytes')) != len(line)):
                    raise ValueError('Source record offset does not match the pinned index.')
            sha.update(line); offset += len(line); processed = number
            try:
                record = json.loads(line)
                inp = json.loads(record['input']) if isinstance(record['input'], str) else record['input']
                record['input'] = inp
                row, aggregate = extract_record(record)
                con.execute('INSERT INTO samples VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', (*row[:2],number,*row[2:]))
                stats['indexed'] += 1
                stats['scalar' if row[3] == 1 else 'collinear'] += 1
                stats['vb' if row[4] == 0 else 'fermi'] += 1
                stats['rank_evidence_'+str(row[-1])] += 1
                if aggregate:
                    aggregates[aggregate[:3]][aggregate[3]].add(row[0])
                if row[1] not in handled_conditions:
                    handled_conditions.add(row[1])
                    try:
                        compressed, payload_sha, projection = pack_training_conditions(inp['physical_conditions'], len(inp['structure']['sites']))
                        con.execute('INSERT INTO training_conditions VALUES(?,?,?,?,?)',
                            (row[1], compressed, payload_sha, PROJECTION_VERSION, canonical(projection)))
                        template_stats['stored'] += 1
                        template_stats['templates_with_removed_known_fields'] += bool(projection['removed_known_fields'])
                    except (ValueError, KeyError, TypeError, IndexError) as error:
                        template_errors[str(error)] += 1
            except (ValueError, KeyError, TypeError, IndexError) as error:
                errors[str(error)] += 1
            if number % 5000 == 0:
                con.commit()
                print(json.dumps({'processed':number,'indexed':stats['indexed'],'seconds':round(time.monotonic()-started,1)}),flush=True)
        if offsets is not None and offsets.readline():
            raise ValueError('Index has more rows than source.')
    source_sha = sha.hexdigest()
    if expected_source and source_sha != expected_source:
        con.close()
        raise ValueError('Source digest mismatch; generated database is not publishable.')
    if expected_records is not None and processed!=expected_records:
        con.close()
        raise ValueError('Source record count mismatch; database is not publishable.')
    for (formula,pseudo,ne), counts in aggregates.items():
        reference = next(iter(counts)) if len(counts)==1 else -1
        con.execute('INSERT INTO formula_priors VALUES(?,?,?,?,?)',(formula,pseudo,ne,reference,len(set.union(*counts.values()))))
    template_stats['records_with_templates'] = con.execute(
        'SELECT count(*) FROM samples s JOIN training_conditions t ON s.conditions=t.conditions').fetchone()[0]
    con.commit(); con.execute('VACUUM'); con.close()
    with database.open('rb') as stream:
        dbsha = hashlib.file_digest(stream,'sha256').hexdigest()
    manifest = {'schema_version':SCHEMA,'source':{'basename':source.name,'sha256':source_sha,'size_bytes':offset,'record_count':processed},
        'source_index':{'basename':index.name,'sha256':index_sha} if index is not None else None,'statistics':dict(stats),'skipped':dict(errors),
        'formula_groups':len(aggregates),'formula_policy':'unanimous reference, >=3 distinct geometries, scalar no-Hubbard, same pseudo group and electron count per reduced formula; never transfers ranks',
        'rank_evidence':{'0':'unavailable','1':'first native columns + 1 estimated global ranks','2':'declared fixed global ranks with consistent aliases, boundary and source sorting provenance'},
        'training_conditions':{'projection_version':PROJECTION_VERSION,'statistics':dict(template_stats),
            'rejected_unique_conditions':dict(template_errors),
            'semantics':'Input-only ML target-protocol conditions; not the actual settings of a QE relaxation. Known trained feature values and site alignment are preserved; unsupported known fields are explicitly removed.'},
        'geometry_matching':'full-precision canonical numeric lattice and periodic fractional sites, original atom order; no fuzzy or formula geometry matching',
        'excluded':['raw structures','raw source instructions','eigenvalues','reference energies','band gaps','k-point paths'],
        'builder_sha256':hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        'builder_helpers_sha256':{name:hashlib.sha256((Path(__file__).resolve().parents[1]/'python'/name).read_bytes()).hexdigest()
            for name in ('electronic_prior.py','training_condition_templates.py')},
        'artifact':{'basename':database.name,'sha256':dbsha,'size_bytes':database.stat().st_size}}
    (output/'manifest.json').write_text(json.dumps(manifest,indent=2),encoding='utf-8')
    print(json.dumps({'complete':True,'seconds':round(time.monotonic()-started,1),**manifest['artifact'],'statistics':dict(stats),'skipped':dict(errors)}),flush=True)
    return manifest


if __name__ == '__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--source',type=Path,required=True);p.add_argument('--index',type=Path)
    p.add_argument('--output',type=Path,required=True);p.add_argument('--source-sha256');p.add_argument('--index-sha256')
    p.add_argument('--expected-records',type=int)
    a=p.parse_args();build(a.source,a.index,a.output,a.source_sha256,a.index_sha256,a.expected_records)
