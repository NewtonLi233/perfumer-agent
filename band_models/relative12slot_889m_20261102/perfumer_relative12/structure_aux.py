"""Joint structural objectives, with no electronic targets or reference routing.

No claim that these losses learn dispersion, orbitals or electronic correlation.
The caller samples unique structures from strict TRAIN only. No separate
pretraining experiment is launched by this module.
"""
from __future__ import annotations
import math
import numpy as np
import torch
from torch import nn
from torch.nn import functional as F


def structure_view(sample):
    view = dict(sample)
    view['physics'] = torch.zeros_like(sample['physics'])
    view['node_physics'] = torch.zeros_like(sample['node_physics'])
    view['reference_request'] = 0
    view['q_spin'] = sample['z'].new_tensor([1,0,0,1,0,1])
    view['channels'] = torch.zeros(1,device=sample['z'].device,dtype=torch.long)
    return view


def noisy_periodic_view(sample, sigma, cutoff):
    """Rebuild the complete noisy cutoff graph, retaining image identities.

    The noisy and clean sites share an unwrapped fractional representation.
    Therefore the noisy edge's integer image directly identifies the clean
    reconstruction target, including edges which entered the noisy cutoff.
    """
    from ase import Atoms
    from ase.neighborlist import neighbor_list
    device = sample['z'].device
    lattice = sample['lattice'].double()
    noise = torch.randn_like(sample['frac']) * sigma
    frac = sample['frac'].double() + noise.double() @ torch.linalg.inv(lattice)
    atoms = Atoms(numbers=np.ones(len(frac),dtype=int), scaled_positions=frac.detach().cpu().numpy(),
                  cell=lattice.detach().cpu().numpy(),pbc=sample['pbc'].cpu().numpy())
    i,j,shifts,vectors,distances = neighbor_list('ijSDd',atoms,cutoff,self_interaction=False)
    view = dict(sample)
    view['frac'] = frac.float()
    view['edge_index'] = torch.as_tensor(np.stack((i,j)),device=device,dtype=torch.long)
    view['edge_shifts'] = torch.as_tensor(shifts,device=device,dtype=torch.long)
    view['edge_vec'] = torch.as_tensor(vectors,device=device,dtype=torch.float32)
    view['edge_dist'] = torch.as_tensor(distances,device=device,dtype=torch.float32)
    ii,jj = view['edge_index']
    clean_vec = (sample['frac'][jj].double()-sample['frac'][ii].double()+view['edge_shifts'])@lattice
    return view, clean_vec.norm(dim=-1).float()


def equivalent_view(sample):
    """Change atom order, origin and wrapping while retaining every image edge."""
    result = dict(sample)
    n, device = len(sample['z']), sample['z'].device
    permutation = torch.randperm(n,device=device)
    inverse = torch.argsort(permutation)
    frac = sample['frac'] + torch.rand(3,device=device)
    wrap = torch.where(sample['pbc'],torch.floor(frac),torch.zeros_like(frac)).long()
    wrapped = frac-wrap
    source,target=sample['edge_index']
    result['edge_index']=inverse[sample['edge_index']]
    result['edge_shifts']=sample['edge_shifts']+wrap[target]-wrap[source]
    result['frac']=wrapped[permutation]
    result['z']=sample['z'][permutation]
    result['node_physics']=sample['node_physics'][permutation]
    # edge_vec and distance represent unchanged physical displacements.
    return result


class StructureObjectives(nn.Module):
    def __init__(self, hidden_dim, enabled=True, masked_species=True, denoising=True,
                 consistency=True, variance_regularization=True, sigma_angstrom=.03,
                 mask_probability=.15, species_weight=1.0, denoising_weight=.25,
                 consistency_weight=.1, variance_weight=.1):
        super().__init__()
        self.enabled=enabled
        self.masked_species,self.denoising=masked_species,denoising
        self.consistency,self.variance_regularization=consistency,variance_regularization
        self.sigma,self.mask_probability=sigma_angstrom,mask_probability
        self.weights=dict(species=species_weight,denoising=denoising_weight,
                          consistency=consistency_weight,variance=variance_weight)
        self.distance_decoder=nn.Sequential(nn.Linear(2*hidden_dim+4,64),nn.SiLU(),nn.Linear(64,1)) if denoising else None
        self.projector=nn.Sequential(nn.Linear(hidden_dim,128),nn.SiLU(),nn.Linear(128,128)) if consistency or variance_regularization else None

    def forward(self, model, samples):
        zero = model.element_embedding.sum()*0
        if not self.enabled: return zero,{}
        clean=[structure_view(s) for s in samples]
        terms={key:zero for key in self.weights}
        if self.masked_species:
            terms['species']=model.auxiliary_loss(clean,self.mask_probability)
        if self.denoising or self.consistency or self.variance_regularization:
            noisy_and_targets=[noisy_periodic_view(s,self.sigma,model.cutoff) for s in clean]
            noisy=[x[0] for x in noisy_and_targets]
            nodes, noisy_context=model.encode_crystals(noisy)
            if self.denoising:
                errors=[]
                for h,s,(_,target) in zip(nodes,noisy,noisy_and_targets):
                    i,j=s['edge_index']; valid=i!=j
                    if not bool(valid.any()): continue
                    unit=s['edge_vec']/s['edge_dist'][:,None].clamp_min(1e-8)
                    axes=s['lattice']/s['lattice'].norm(dim=-1,keepdim=True)
                    features=torch.cat((h[i],h[j],s['edge_dist'][:,None]/model.cutoff,unit@axes.T),-1)
                    delta=self.distance_decoder(features).squeeze(-1)*self.sigma
                    residual=(s['edge_dist']+delta-target)/self.sigma
                    errors.append(F.smooth_l1_loss(residual[valid],torch.zeros_like(residual[valid])))
                terms['denoising']=torch.stack(errors).mean() if errors else zero
            if self.projector is not None:
                clean_context=model.encode_structure([equivalent_view(s) for s in clean])
                a,b=self.projector(clean_context),self.projector(noisy_context)
                if self.consistency:
                    terms['consistency']=F.mse_loss(F.normalize(a,dim=-1),F.normalize(b,dim=-1))
                if self.variance_regularization and len(samples)>1:
                    # Nonzero variance objective makes a constant representation costly.
                    terms['variance']=(F.relu(1-torch.sqrt(a.var(0,unbiased=False)+1e-4)).mean()+
                                       F.relu(1-torch.sqrt(b.var(0,unbiased=False)+1e-4)).mean())*.5
        total=sum(self.weights[k]*v for k,v in terms.items())
        return total,{f'aux_{k}':float(v.detach()) for k,v in terms.items()}
