"""Specify a complete ML target protocol, separately from measured/QE facts."""
from copy import deepcopy
import math
import numpy as np

VERSION = 'training-compatible-target-v1'
CRYSTAL_SYSTEMS = ('triclinic','monoclinic','orthorhombic','tetragonal','trigonal','hexagonal','cubic')
SOURCE_SHA256 = '134637aad329b09caf99849aa9bcfdca255618f3bd566775e9ad60eac7017c04'


def default_conditions(n_sites, electron_count, n_spin):
    """Versioned PBE/PAW target convention; never an assertion about a QE job.

    Record-weighted input-only statistics of 113318 eligible source records:
    Gaussian 112484; width .01 eV 36936 (mode); cutoff 520 eV 68881;
    dimensionality 3 68881; SCF tolerance/site 5e-5 eV 51696 (mode);
    initial moment 1 muB 1556761 sites (mode); every observed PP is PAW/PBE.
    Unique compatible source templates take precedence over this convention.
    """
    if type(electron_count) not in (int,float) or not math.isfinite(electron_count) or electron_count <= 0:
        raise ValueError('The model target protocol requires a finite positive electron count.')
    return {
        'physical_dimensionality':3, 'physical_pbc':[True]*3, 'calculation_pbc':[True]*3,
        'electron_count':float(electron_count),
        'occupations':{'mode':'smearing','smearing':'gaussian','width_ev':.01},
        'precision':{'plane_wave_cutoff_ev':520.,'scf_convergence_criterion':'total_energy_change',
                     'scf_energy_tolerance_ev':round(5e-5*n_sites,12)},
        'spin':{'representation':'scalar' if n_spin==1 else 'collinear','spin_orbit':False,'noncollinear':False,
                'quantization_axis':[0.,0.,1.],'initial_moments_mu_b':[1.]*n_sites},
        'hubbard':{'enabled':False},
        'pseudopotentials':{'by_site':[{'type':'paw','xc_functional':'PBE'} for _ in range(n_sites)]},
        'known_mask':{'physical_dimensionality':True,'physical_pbc':True,'calculation_pbc':True,'electron_count':True,
            'occupations':{'mode':True,'smearing':True,'width_ev':True},
            'precision':{'plane_wave_cutoff_ev':True,'scf_convergence_criterion':True,'scf_energy_tolerance_ev':True},
            'spin':{'representation':True,'spin_orbit':True,'noncollinear':True,'quantization_axis':True,'initial_moments_mu_b':True},
            'hubbard':{'enabled':True},'pseudopotentials':{'by_site':[{'type':True,'xc_functional':True} for _ in range(n_sites)]}}}


def infer_crystal_system(structure):
    """Classify the unchanged periodic embedding; do not standardize its cell."""
    import spglib
    from ase.data import atomic_numbers
    tolerance=1e-3
    dataset=spglib.get_symmetry_dataset((np.asarray(structure['lattice'],float),
        np.asarray([s['frac'] for s in structure['sites']],float),
        [atomic_numbers[s['element']] for s in structure['sites']]),symprec=tolerance)
    number=int(dataset.number) if dataset is not None else None
    category=(next(name for upper,name in ((2,'triclinic'),(15,'monoclinic'),(74,'orthorhombic'),
        (142,'tetragonal'),(167,'trigonal'),(194,'hexagonal'),(230,'cubic')) if number<=upper) if number else None)
    crystal={'category':category,'code':CRYSTAL_SYSTEMS.index(category) if category else None,
        'encoding_version':'crystal-system-v1','known_mask':{'category':category is not None,'code':category is not None}}
    return crystal,{'source':'spglib_periodic_embedding','category':category,'spacegroup_number':number,
        'symprec_angstrom':tolerance,'cell_or_sites_modified':False,
        'scope':'crystal symmetry of the supplied cell, including its vacuum embedding'}


def _child(mask,key):
    return True if mask is True else mask.get(key) if isinstance(mask,dict) else mask[key] if isinstance(mask,list) and isinstance(key,int) and key<len(mask) else None


def _paths(value,mask,path=''):
    if isinstance(value,dict):
        return [leaf for key,item in value.items() if key!='known_mask'
                for leaf in _paths(item,_child(mask,key),path+'.'+key if path else key)]
    if isinstance(value,list):
        return [leaf for i,item in enumerate(value) for leaf in _paths(item,_child(mask,i),f'{path}[{i}]')]
    return [path] if mask is True else []


def incompatible_training_leaves(partial,template):
    """Known partial-input leaves must be proven equal before source selection."""
    mismatches=[]
    def visit(value,mask,source,source_mask,path):
        if mask is False:
            return
        if isinstance(value,dict):
            if mask is not True and not isinstance(mask,dict):
                raise ValueError('physical_conditions needs a parallel known_mask object at '+path)
            for key,item in value.items():
                if key in ('known_mask','schema_version'):continue
                visit(item,_child(mask,key),source.get(key) if isinstance(source,dict) else None,
                    _child(source_mask,key),path+'.'+key if path else key)
        elif isinstance(value,list):
            if mask is not True and (not isinstance(mask,list) or len(mask)!=len(value)):
                raise ValueError('physical_conditions list known_mask must be aligned at '+path)
            for i,item in enumerate(value):
                visit(item,_child(mask,i),source[i] if isinstance(source,list) and i<len(source) else None,
                    _child(source_mask,i),f'{path}[{i}]')
            if isinstance(source,list) and len(source)!=len(value):mismatches.append(path)
        elif mask is not True or value is None:
            raise ValueError('physical_conditions has a missing or invalid known_mask at '+path)
        elif source_mask is not True or source!=value:
            mismatches.append(path)
    template=template if isinstance(template,dict) else {}
    visit(partial,partial.get('known_mask',{}),template,template.get('known_mask',{}),'')
    return sorted(set(mismatches))


def _merge(base,base_mask,value,mask,path,explicit,unknown):
    if mask is False:
        unknown.append(path)
        return (deepcopy(base),deepcopy(base_mask)) if base is not None else (None,False)
    if isinstance(value,dict):
        result={key:deepcopy(item) for key,item in base.items() if key!='known_mask'} if isinstance(base,dict) else {}
        masks={k:_child(base_mask,k) for k in result}
        for key,item in value.items():
            if key=='known_mask':continue
            result[key],masks[key]=_merge(result.get(key),masks.get(key),item,_child(mask,key),
                path+'.'+key if path else key,explicit,unknown)
        return result,masks
    if isinstance(value,list):
        # Site lists remain exactly aligned; never broadcast a short caller list.
        if isinstance(base,list) and len(base)!=len(value):
            raise ValueError('Explicit physical conditions have a different list length: '+path)
        pairs=[_merge(base[i] if isinstance(base,list) else None,_child(base_mask,i),item,_child(mask,i),
            f'{path}[{i}]',explicit,unknown) for i,item in enumerate(value)]
        return [p[0] for p in pairs],[p[1] for p in pairs]
    explicit.append(path)
    return deepcopy(value),True


def resolve_target_protocol(structure,n_spin,resolution,physical_conditions=None):
    """Merge only partial conditions; complete archived requests bypass this API.

    Explicit known leaves win. Unknown partial-input leaves select the target
    template/default and are recorded as resolved assumptions. This does not
    make their source evidence known. Complete archived inputs bypass this path.
    """
    from bandgnn.data import PHYSICS_ALLOWLIST,validate_known
    template=resolution.get('model_target_conditions')
    use_template=isinstance(template,dict)
    electron=resolution['electron_count']['value']
    pc=deepcopy(template) if use_template else default_conditions(len(structure['sites']),electron,n_spin)
    baseline_paths=set(_paths(pc,pc['known_mask']))
    explicit,unknown=[],[]
    if physical_conditions is not None:
        if not isinstance(physical_conditions,dict) or not isinstance(physical_conditions.get('known_mask'),dict):
            raise ValueError('Partial physical_conditions must include a parallel known_mask object.')
        extra=set(physical_conditions)-set(PHYSICS_ALLOWLIST)-{'known_mask','schema_version'}
        if extra:raise ValueError('Unsupported physical condition fields: '+', '.join(sorted(extra)))
        validate_known(physical_conditions,physical_conditions['known_mask'])
        pc,masks=_merge(pc,pc['known_mask'],physical_conditions,physical_conditions['known_mask'],'',explicit,unknown)
        pc['known_mask']=masks
    validate_known(pc,pc['known_mask'])
    spin=pc.get('spin') or {}
    if spin.get('representation')!=('scalar' if n_spin==1 else 'collinear'):
        raise ValueError('The requested spin channels conflict with physical_conditions.spin.representation.')
    if spin.get('spin_orbit') is True or spin.get('noncollinear') is True:
        raise ValueError('SOC and noncollinear physics are not supported by the frozen band model.')
    if _child(pc['known_mask'],'electron_count') is True and abs(float(pc['electron_count'])-electron)>1e-8:
        raise ValueError('The model electron count conflicts with the selected band request basis.')
    hubbard=pc.get('hubbard') or {}
    if hubbard.get('enabled') is True and not hubbard.get('terms'):
        raise ValueError('Known Hubbard-enabled conditions require explicit site-aligned terms.')
    if hubbard.get('enabled') is False and hubbard.get('terms'):
        raise ValueError('Hubbard terms conflict with the disabled target protocol.')
    for group,key in (('occupations','width_ev'),('precision','plane_wave_cutoff_ev'),('precision','scf_energy_tolerance_ev')):
        value=(pc.get(group) or {}).get(key)
        if value is not None and (type(value) not in (int,float) or not math.isfinite(value) or value<=0):
            raise ValueError(f'physical_conditions.{group}.{key} must be finite and positive.')
    crystal,crystal_evidence=infer_crystal_system(structure)
    policy='supported_training_condition_template_v1' if use_template else 'training_compatible_target_defaults_v1'
    metadata={'version':VERSION,'kind':'training_template' if use_template else 'training_default',
        'source':'unique_compatible_training_conditions' if use_template else 'record_weighted_training_convention',
        'estimated':not use_template or bool(explicit or unknown),
        'source_dataset_sha256':SOURCE_SHA256,'defaulted_fields':sorted(path for path in baseline_paths-set(explicit)
            if not any(path==u or path.startswith(u+'.') or path.startswith(u+'[') for u in unknown)) if not use_template else [],
        'explicit_fields':explicit,'explicit_unknown_fields':unknown,
        'resolved_unknown_fields':sorted(path for path in _paths(pc,pc['known_mask'])
            if any(path==u or path.startswith(u+'.') or path.startswith(u+'[') for u in unknown)),
        'known_mask_meaning':'specified_model_target_not_measurement',
        'crystal_system':crystal_evidence,'input_geometry_pbc':list(structure.get('pbc',[True]*3)),
        'model_condition_pbc':pc.get('calculation_pbc'),
        'default_recipe':'PAW/PBE; 520 eV; Gaussian .01 eV; SCF 5e-5 eV per site; scalar/collinear as requested',
        'smearing_selection':'Within the 520 eV/3D training family, .01 eV is the overall mode and the Fermi-reference mode (25665 versus 8892 at .001 eV); retain this protocol when the reference pilot changes its reference.',
        'limitations':['Default conditions specify the model target protocol; they are not measured conditions or QE settings.',
            'The periodic-supercell training convention does not change the supplied geometry or its graph periodicity.']}
    resolution['target_protocol']=metadata
    resolution['model_condition_policy']=policy
    resolution['electron_count']['encoded_as_target']=_child(pc['known_mask'],'electron_count') is True
    if use_template:
        resolution['source_training_conditions']=deepcopy(template)
    resolution['model_target_conditions']=deepcopy(pc)
    metadata['final_conditions_location']='model_input.physical_conditions'
    return pc,crystal,metadata
