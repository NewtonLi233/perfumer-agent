"""Agent-conditioned relative twelve-slot contract: no absolute band identifiers."""
import json
import numpy as np
from .physics import spin_condition_from_input, require

INPUT_VERSION='perfumer-band-model-input-relative-12slot-v1'
OUTPUT_VERSION='perfumer-band-model-output-relative-12slot-v1'
AXIS='fixed_full_path_12_slots'
SPECTRAL_CONTRACT={'version':'relative-12slot-v1','band_count':12,'valence_count':6,'conduction_count':6,
    'ordering':'existing_ascending_energy_slots','fixed_full_path_slots':True,'agent_specifies_target':True}
RULES={'metal_fermi_window':('fermi_zero','first_k_fermi_6_plus_6_fixed_full_path_indices'),
       'nonmetal_band_edge':('shared_vbm_zero','occupied_empty_boundary_6_plus_6_fixed_full_path_indices')}
FORBIDDEN_MODEL_KEYS=frozenset({'requested_band_indices','occupied_band_count_per_channel',
    'anchor_below_fermi_count_per_channel','reference_energy_ev','fixed_energy_rank_indices_per_channel',
    'fixed_band_indices_per_channel','fixed_band_numbers_one_based_per_channel','original_band_indices_per_k',
    'selected_sorting_permutation_original_index','native_band_indices_per_k','full_spectrum_band_counts_per_channel',
    'occupation_boundary_verified_at_all_kpoints','occupation_evidence_method'})
INPUT_KEYS={'schema_version','structure','physical_conditions','k_geometry','band_request','target_kind'}
OUTPUT_KEYS={'schema_version','band_axis_semantics','channel_ids','eigenvalues_ev','energy_reference',
             'label_valid_mask','selection_rule','spin_representation','target_kind'}
REQUEST_KEYS={'band_axis_semantics','energy_reference','num_conduction_bands','num_valence_bands','sampling_mode',
              'selection_parameters','selection_rule','target_kind'}
METAL_PARAMS={'anchor_kpoint_index_zero_based','anchor_kpoint_fractional','anchor_label',
              'anchor_label_source_evidence','partition','reanchor_at_path_breaks'}

def strict_pairs(items):
    d={}
    for k,v in items:
        require(k not in d,'Duplicate JSON object key: '+k)
        d[k]=v
    return d

def loads(raw):
    def bad(v):raise ValueError('Invalid nonfinite JSON constant: '+v)
    return json.loads(raw,object_pairs_hook=strict_pairs,parse_constant=bad)

def parse_record(raw):
    outer=loads(raw)
    require(type(outer) is dict and set(outer)=={'instruction','input','output'},'Outer instruction/input/output fields required')
    require(all(type(v) is str for v in outer.values()),'All outer fields remain JSON strings')
    return loads(outer['input']),loads(outer['output'])

def array(value,shape,name,kind='number'):
    a=np.asarray(value)
    require(a.shape==shape,f'{name}: expected {shape}, got {a.shape}')
    require(a.dtype.kind in ('b' if kind=='bool' else 'iu' if kind=='int' else 'fiu'),name+': type')
    if kind=='number':require(np.isfinite(a).all(),name+': nonfinite')
    return a

def validate_input(inp):
    require(type(inp) is dict and set(inp)==INPUT_KEYS,'New relative input keys required')
    require(inp['schema_version']==INPUT_VERSION,'Wrong input version; no old index-schema fallback')
    request=inp['band_request']
    require(type(request) is dict and set(request)==REQUEST_KEYS,'Reviewed band_request keys required')
    kind=inp['target_kind']
    require(kind in RULES and request['target_kind']==kind,'Agent must supply a consistent target_kind')
    ref,rule=RULES[kind]
    require(request['energy_reference']==ref and request['selection_rule']==rule,'Target/reference/rule mismatch')
    require(request['band_axis_semantics']==AXIS and request['sampling_mode']=='full_actual_path','Twelve fixed path slots required')
    require(all(type(request[k]) is int and request[k]==6 for k in ('num_valence_bands','num_conduction_bands')),'Six plus six required')
    params=request['selection_parameters']
    require(type(params) is dict and params.get('reanchor_at_path_breaks') is False,'No path reanchoring')
    require(set(params)<= (METAL_PARAMS if kind=='metal_fermi_window' else {'reanchor_at_path_breaks'}),'Forbidden/unreviewed selection field')
    context=spin_condition_from_input(inp)  # conditions/channels entirely from input
    structure=inp['structure'];geo=inp['k_geometry']
    require(bool(structure['sites']),'Empty structure')
    lattice=array(structure['lattice']['matrix'],(3,3),'lattice').astype(float)
    require(abs(np.linalg.det(lattice))>1e-8,'Singular lattice')
    pbc=array(structure['lattice']['pbc'],(3,),'pbc','bool')
    q=array(geo['kpoints_fractional'],(context['kpoints'],3),'kpoints').astype(float)
    cart=array(geo['kpoints_cartesian_inv_angstrom'],q.shape,'cartesian k').astype(float)
    reciprocal=array(geo['reciprocal_lattice_inv_angstrom'],(3,3),'reciprocal').astype(float)
    require(np.allclose(lattice@reciprocal.T,2*np.pi*np.eye(3),atol=2e-5,rtol=2e-5),'Reciprocal lattice mismatch')
    require(np.allclose(q@reciprocal,cart,atol=2e-5,rtol=2e-5),'Cartesian k mismatch')
    require(not np.any(np.abs(q[:,~pbc])>1e-7),'Hermitian head requires zero momentum on nonperiodic lattice axes')
    breaks=array(geo['path_break_before'],(len(q),),'breaks','bool')
    require(bool(breaks[0]),'First k point must start a path section')
    edges=np.asarray(geo['neighbor_edges'],dtype=np.int64).reshape(-1,2)
    require(all(type(e) is list and len(e)==2 and all(type(v) is int for v in e) for e in geo['neighbor_edges']),'Invalid neighbor edge types')
    require(not edges.size or ((edges>=0).all() and (edges<len(q)).all()),'K edge out of bounds')
    if edges.size:require(not breaks[edges[:,1]].any(),'K edge crosses path break')
    for segment in geo['segments']:
        a,b=segment['start_index'],segment['end_index']
        require(type(a) is int and type(b) is int and 0<=a<=b<len(q),'Invalid path segment')
    if kind=='metal_fermi_window':
        require(type(params.get('anchor_kpoint_index_zero_based')) is int and params['anchor_kpoint_index_zero_based']==0,'Metal anchor must be actual first k point')
        anchor=array(params['anchor_kpoint_fractional'],(3,),'anchor').astype(float)
        require(np.array_equal(anchor,q[0]),'Metal anchor differs from first actual k point')
    else:anchor=np.zeros(3)
    abc=array([site['abc'] for site in structure['sites']],(len(structure['sites']),3),'fractional sites').astype(float)
    return dict(context=context,lattice=lattice,pbc=pbc,k_frac=q,k_cart=cart,reciprocal=reciprocal,
                path_break_before=breaks,k_edges=edges.T,anchor_k_frac=anchor,frac=abc)

def validate_record(inp,out):
    d=validate_input(inp)
    require(type(out) is dict and set(out)==OUTPUT_KEYS,'New relative output keys required')
    require(out['schema_version']==OUTPUT_VERSION and out['band_axis_semantics']==AXIS,'Wrong output version/axis')
    for key in ('target_kind','energy_reference','selection_rule'):
        require(out[key]==inp['band_request'][key],key+': input/output mismatch')
    ctx=d['context']
    require(out['channel_ids']==ctx['channel_ids'] and out['spin_representation']==ctx['spin_mode'],'Real channel order must agree with input')
    shape=(len(ctx['channels']),len(d['k_frac']),12)
    y=array(out['eigenvalues_ev'],shape,'energies').astype(float)
    mask=array(out['label_valid_mask'],shape,'valid mask','bool')
    require(mask.any(),'No valid labels')
    maximum=np.maximum.accumulate(np.where(mask,y,-np.inf),axis=-1)
    require(not ((y[...,1:]<maximum[...,:-1]-1e-7)&mask[...,1:]).any(),'Source slot ordering is invalid; labels will not be reordered')
    d.update(y=y,label_mask=mask)
    return d
