"""Carry a model target protocol through verified relaxation, separately from QE."""
from copy import deepcopy
import numpy as np

from electronic_prior import geometry_key, lookup, normalized_geometry
from structures import fingerprint


def build_training_selection_context(original_structure, final_structure, verified_state,
                                     qe_context, *, lineage=None):
    """Preserve training metadata only with a verified original→final chain.

    A failure returns independent QE evidence, never a QE-derived model basis.
    The public resolver will then use final-geometry training metadata or its
    declared PAW-default estimate, without copying the QE electron count.
    """
    evidence = deepcopy(qe_context) if isinstance(qe_context,dict) else None

    def fallback(reason):
        return {'source':'qe_evidence_only','verified':False,
            'structure_fingerprint':fingerprint(final_structure), 'qe_evidence':evidence,
            'model_basis_rejection':reason, 'relaxation_lineage':deepcopy(lineage)}

    if not isinstance(original_structure,dict) or not isinstance(lineage,dict) or lineage.get('verified') is not True:
        return fallback('No verified original-geometry chain; no training conditions inherited.')
    if not isinstance(verified_state,dict) or verified_state.get('converged') is not True or verified_state.get('refinement_run') is not True:
        return fallback('Relaxation state is not verified and converged.')
    source_hash, final_hash = geometry_key(original_structure).hex(), geometry_key(final_structure).hex()
    if (lineage.get('input_geometry_sha256')!=source_hash or lineage.get('output_geometry_sha256')!=final_hash
            or verified_state.get('input_hash')!=fingerprint(original_structure)
            or verified_state.get('output_hash')!=fingerprint(final_structure)):
        return fallback('Original/final geometry hashes do not match the verified relaxation chain.')
    initial, final = normalized_geometry(original_structure), normalized_geometry(final_structure)
    if ([s['element'] for s in initial['sites']]!=[s['element'] for s in final['sites']]
            or initial['pbc']!=final['pbc']
            or not np.allclose(initial['lattice'],final['lattice'],atol=1e-5,rtol=0)):
        return fallback('Atom order, composition, PBC, or fixed-cell identity changed; the training basis must be resolved anew.')
    prior = lookup(original_structure,allow_partial=True)
    if not prior or prior.get('formula_prior'):
        return fallback('No compatible original-geometry training metadata; resolve the target protocol from the final structure.')
    actual_spin = evidence.get('spin_channels') if evidence else None
    if actual_spin is not None and actual_spin != prior['spin_channels']:
        return fallback('The source training spin protocol differs from the relaxation spin protocol.')
    if actual_spin is None and prior['spin_channels']!=1:
        return fallback('The original magnetic protocol cannot be verified through this relaxation.')
    actual_pc = evidence.get('physical_conditions',{}) if evidence else {}
    target_pc = prior.get('training_physical_conditions',{})
    actual_charge = actual_pc.get('total_charge_e') if actual_pc.get('known_mask',{}).get('total_charge_e') is True else None
    target_charge = target_pc.get('total_charge_e') if target_pc.get('known_mask',{}).get('total_charge_e') is True else None
    if actual_charge is None and target_charge is not None and abs(float(target_charge))>1e-8:
        return fallback('A nonzero source charge is known but the relaxation charge is unverified; no training protocol inherited.')
    if actual_charge is not None and (abs(float(actual_charge))>1e-8 if target_charge is None else abs(float(actual_charge)-float(target_charge))>1e-8):
        return fallback('Charge transfer between source and relaxation is not established; no training protocol inherited.')
    context = deepcopy(prior)
    context.update(source='training_request_basis',verified=True,structure_fingerprint=fingerprint(final_structure),
        qe_evidence=evidence,
        model_basis={'source':'internal_training_metadata','kind':'inherited_training_request_protocol',
            'inheritance_verified':True,'source_structure_fingerprint':fingerprint(original_structure),
            'final_structure_fingerprint':fingerprint(final_structure),'source_geometry_sha256':source_hash,
            'final_geometry_sha256':final_hash,'record_ids':prior['evidence']['record_ids'],
            'source_dataset_sha256':prior['evidence']['source_sha256'],
            'final_geometry_exact_training_match_claimed':False,
            'rank_evidence':prior['rank_evidence'],'rank_offset_applied':False,
            'lineage':deepcopy(lineage)})
    # This changes the geometry of the query, not the physical target protocol.
    # Never substitute source eigenvalues, source coordinates, or QE band ranks.
    return context
