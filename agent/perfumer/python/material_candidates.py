"""Bounded, auditable substitution/strain hypotheses and real ML band screening."""
from __future__ import annotations

import copy
import csv
import json
import math
from pathlib import Path
import tempfile

import numpy as np
from ase.data import atomic_numbers
from ase.io import write
from structures import fingerprint, to_atoms, to_structure, chemical_formula


def generate_material_candidates(structure, workspace, params, check_cancelled=lambda: None):
    """Enumerate the parent, explicit substitutions and isotropic cell strains.

    A substitution without site_indices enumerates individual parent sites and
    then the full matching species set. It is not an alloy disorder model, a
    magnetic search, synthesis prediction or crystal-structure optimization.
    """
    allowed = {'structure_spec', 'substitutions', 'isotropic_strains', 'max_candidates',
        'target_band_gap_ev', 'target_metallic', 'convention', 'n_kpoints', 'screen_bands',
        'requested_band_indices', 'n_spin', 'physical_conditions', 'kpath'}
    if not isinstance(params, dict) or set(params) - allowed:
        raise ValueError('Unsupported candidate generation parameters.')
    count=params.get('max_candidates',6)
    points=params.get('n_kpoints',60)
    if type(count) is not int or not 1<=count<=12 or type(points) is not int or not 10<=points<=100:
        raise ValueError('max_candidates must be 1..12 and n_kpoints must be 10..100 integers.')
    screen=params.get('screen_bands',True)
    if type(screen) is not bool:
        raise ValueError('screen_bands must be boolean.')
    convention=params.get('convention')
    if convention is not None and convention not in {'vb','fermi'}:
        raise ValueError('convention must be vb or fermi.')
    if screen:
        import band_infer as bi
        # Validate explicit overrides before creating files. Automatic fields are
        # resolved again for each candidate's actual composition below.
        try:
            bi.validate_band_input(structure, convention=convention, n_kpoints=points, kpath=params.get('kpath'),
                requested_band_indices=params.get('requested_band_indices'), n_spin=params.get('n_spin'),
                physical_conditions=params.get('physical_conditions'))
        except ValueError as error:
            # A parent with too few occupied bands is recorded per candidate below;
            # substituted candidates can have enough.
            if not str(error).startswith('BAND_CELL_TOO_SMALL'):
                raise
    gap=params.get('target_band_gap_ev'); metallic=params.get('target_metallic')
    if gap is not None and (isinstance(gap,bool) or not isinstance(gap,(int,float)) or not math.isfinite(gap) or not 0<=gap<=20):
        raise ValueError('target_band_gap_ev must be a finite value in [0, 20].')
    if gap is not None and convention=='fermi':
        raise ValueError('Band-gap targeting requires the vb band convention.')
    if metallic is not None and type(metallic) is not bool:
        raise ValueError('target_metallic must be boolean.')
    if metallic is True and gap is not None and gap>0.001:
        raise ValueError('A positive gap target conflicts with target_metallic=true.')
    strains=params.get('isotropic_strains',[0.])
    if not isinstance(strains,list) or not 1<=len(strains)<=12 or any(
        isinstance(s,bool) or not isinstance(s,(int,float)) or not math.isfinite(s) or not -.1<=s<=.1 for s in strains):
        raise ValueError('isotropic_strains must contain 1..12 finite strains in [-0.1, 0.1].')
    strains=list(dict.fromkeys(float(s) for s in strains))
    substitutions=params.get('substitutions',[])
    if not isinstance(substitutions,list) or len(substitutions)>12:
        raise ValueError('At most 12 substitutions are supported.')
    atoms=to_atoms(structure)
    if len(atoms)>128:
        raise ValueError('Candidate screening is limited to 128 parent atoms.')
    elements=atoms.get_chemical_symbols()
    transformations=[]
    for item in substitutions:
        if not isinstance(item,dict) or set(item)-{'from','to','site_indices'}:
            raise ValueError('Substitution fields are from, to and optional site_indices.')
        old,new=item.get('from'),item.get('to')
        if not isinstance(old,str) or not isinstance(new,str) or old not in atomic_numbers or new not in atomic_numbers or old==new or old not in elements or min(atomic_numbers[old],atomic_numbers[new])<1:
            raise ValueError('Substitution requires distinct valid elements and a source element in the parent.')
        matching=[i for i,e in enumerate(elements) if e==old]
        explicit=item.get('site_indices')
        if explicit is not None:
            if not isinstance(explicit,list) or not explicit or any(type(i) is not int or i not in matching for i in explicit) or len(set(explicit))!=len(explicit):
                raise ValueError('site_indices must be unique zero-based parent indices with the from element.')
            selections=[sorted(explicit)]
        else:
            selections=[[i] for i in matching]
            if len(matching)>1:
                selections.append(matching)
        transformations.extend(dict(from_element=old,to_element=new,site_indices=indices) for indices in selections)
    ws=Path(workspace).resolve()
    root=ws/'candidate-runs'; root.mkdir(parents=True,exist_ok=True)
    folder=Path(tempfile.mkdtemp(prefix='candidates-',dir=root))
    files=[]
    def add(path,label,description):
        files.append(dict(path=path.relative_to(ws).as_posix(),filename=path.name,label=label,
            description=description,bytes=path.stat().st_size))
    def save_json(path,value,label):
        path.write_text(json.dumps(value,ensure_ascii=False,indent=2,allow_nan=False),encoding='utf-8')
        add(path,label,'Recorded input, transformation provenance or real model output')
    def save_structure(st,prefix,label):
        save_json(folder/(prefix+'.json'),st,label+' JSON')
        a=to_atoms(st)
        for suffix,fmt in (('.cif','cif'),('.vasp','vasp')):
            path=folder/(prefix+suffix)
            write(str(path),a,format=fmt,**(dict(direct=True,vasp5=True,sort=True) if fmt=='vasp' else {}))
            add(path,label+(' CIF' if fmt=='cif' else ' POSCAR'),'Unrelaxed candidate cell; JSON retains original site order and periodicity')
    parent=copy.deepcopy(structure)
    save_structure(parent,'parent','Parent structure')
    save_json(folder/'request.json',dict(tool='generate_material_candidates',params=params,
        parent_structure=parent,parent_fingerprint=fingerprint(parent)),'Generation request')
    # Baseline first, then changes at the unstrained cell, then requested strain
    # variants. The count cap is visible, so no hidden optimization or selection.
    specs=[(None,0.)]+[(t,0.) for t in transformations]
    specs.extend((t,s) for s in strains if s!=0 for t in [None,*transformations])
    candidates=[]; seen=set(); kpath=None; path_labels={}; path_breaks=[]
    if screen:
        import band_infer as bi
        # One path for every candidate: the user's path when given, otherwise the parent's standard path.
        # Substitution and isotropic strain keep the lattice type, so the names and breaks carry over.
        if params.get('kpath') is not None:
            path,path_labels,path_breaks,_=bi.resolve_kpath(structure,params['kpath'],points)
        else:
            path,path_labels,_,path_breaks=bi.auto_path(structure,points)
        kpath=np.asarray(path).tolist()
    for transform,strain in specs:
        check_cancelled()
        changed=atoms.copy()
        if transform:
            for index in transform['site_indices']:
                changed[index].symbol=transform['to_element']
        changed.set_cell(atoms.cell.array*(1+strain),scale_atoms=True)
        # Rebuild only geometry from ASE. Parent model inputs, training-condition
        # templates and electron/rank caches must never follow a substitution.
        candidate=to_structure(changed)
        identity=fingerprint(candidate)
        if identity in seen:
            continue
        seen.add(identity)
        if len(candidates)>=count:
            break
        cid=f'candidate-{len(candidates)+1:02d}'
        formula=chemical_formula(changed.get_chemical_symbols())
        candidate['name']=formula
        provenance=dict(parent_fingerprint=fingerprint(parent),parent_site_order_preserved=True,
            substitution=transform,isotropic_strain=strain,cell_scale_factor=1+strain,
            geometry_status='unrelaxed',qe_verified=False)
        candidate['generation']=provenance
        save_structure(candidate,cid,cid)
        item=dict(candidate_id=cid,formula=formula,structure=candidate,
            structure_path=(folder/(cid+'.json')).relative_to(ws).as_posix(),
            structure_fingerprint=identity,provenance=provenance,screen_status='not_requested',analysis=None)
        if screen:
            print(json.dumps({'progress':f'Screening {cid} ({item["formula"]}) with the Band model.'}),flush=True)
            # Failure is recorded per candidate; do not invent a score or silently
            # replace unsupported elements, physics or model assets.
            try:
                result=bi.predict_bands(candidate,convention=convention,kpath_frac=kpath,n_kpoints=points,
                    path_annotation=(path_labels,path_breaks),
                    requested_band_indices=params.get('requested_band_indices'), n_spin=params.get('n_spin'),
                    physical_conditions=params.get('physical_conditions'))
                save_json(folder/(cid+'-bands.json'),result,cid+' Band prediction')
                item.update(screen_status='predicted',analysis=result['analysis'],model_provenance=result['model_provenance'],
                    band_request_resolution=result.get('band_request_resolution'))
            except (ValueError,RuntimeError,FileNotFoundError) as error:
                item.update(screen_status='failed',screen_error=str(error))
        analysis=item['analysis'] or {}
        gap_eligible = analysis.get('eligible_for_gap_target') is True and isinstance(analysis.get('band_gap_ev'), (int, float))
        metallicity_eligible = analysis.get('eligible_for_metallicity_target') is True and type(analysis.get('is_metallic_by_prediction')) is bool
        item['target_gap_error_ev']=abs(analysis['band_gap_ev']-gap) if gap is not None and gap_eligible else None
        item['target_metallicity_match']=(analysis['is_metallic_by_prediction']==metallic
            if metallic is not None and metallicity_eligible else None)
        item['target_eligible'] = (gap is None or gap_eligible) and (metallic is None or metallicity_eligible)
        item['electronic_character'] = analysis.get('electronic_character')
        candidates.append(item)
    def sort_key(item):
        return (not item['target_eligible'], item['screen_status']!='predicted',item['target_metallicity_match'] is False,
            item['target_gap_error_ev'] if item['target_gap_error_ev'] is not None else float('inf'),item['candidate_id'])
    ranking=sorted(candidates,key=sort_key) if screen and (gap is not None or metallic is not None) else candidates
    table=[]
    for rank,item in enumerate(ranking,1):
        analysis=item['analysis'] or {}
        table.append(dict(rank=rank,candidate_id=item['candidate_id'],formula=item['formula'],
            screen_status=item['screen_status'],target_eligible=item['target_eligible'],
            electronic_character=analysis.get('electronic_character'), band_gap_ev=analysis.get('band_gap_ev'),
            gap_type=analysis.get('gap_type'), direct_gap_ev=analysis.get('direct_gap_ev'),
            is_metallic_by_prediction=analysis.get('is_metallic_by_prediction'),
            target_gap_error_ev=item['target_gap_error_ev'],target_metallicity_match=item['target_metallicity_match'],
            geometry_status='unrelaxed',screen_error=item.get('screen_error')))
    csv_path=folder/'screening.csv'
    with csv_path.open('w',encoding='utf-8',newline='') as handle:
        writer=csv.DictWriter(handle,fieldnames=list(table[0])); writer.writeheader(); writer.writerows(table)
    add(csv_path,'Candidate screening CSV','Band gap and character of each candidate')
    result=dict(schema_version='perfumer-material-candidates-v1',input_structure=parent,
        parent_fingerprint=fingerprint(parent),candidate_count=len(candidates),candidates=candidates,screening=table,
        target=dict(band_gap_ev=gap,metallic=metallic),kpoints_frac=kpath,highsym_labels=path_labels,segment_breaks=path_breaks,
        generation_protocol='parent + indexed substitutions + isotropic strains; deterministic enumeration capped at max_candidates',
        selection_order='parent, unstrained substitutions, requested nonzero strains with parent/substitutions',
        candidate_cap=count,enumeration_truncated=len(seen)>count,
        ranking_rule='eligible predicted metrics first, successful prediction, requested metallicity match, absolute requested gap error, candidate ID',
        resource_policy='one candidate at a time; per-candidate geometry/descriptor/k-chunk budget; per-job model cache released on worker exit',
        geometry='unrelaxed candidates on the same fractional k path as the parent',
        output_directory=folder.relative_to(ws).as_posix())
    save_json(folder/'result.json',result,'Complete candidate output')
    result['downloads']=files
    return result
