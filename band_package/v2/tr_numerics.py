"""Numerical identities needed to keep strict FP32 TR under batch execution."""
import torch

def ordered_index_plan(index,count):
    """Build a graph-local stable grouping; neither tensor carries gradients."""
    return torch.argsort(index,stable=True),torch.bincount(index,minlength=count)


def ordered_index_sum(values,index,count,plan=None):
    """Fixed-order sum, optionally reusing a plan for this exact index/count.

    The caller owns the plan for the duration of one graph encode. Reuse only
    with the same index and count; no global cache retains graph tensors.
    """
    order,lengths=ordered_index_plan(index,count) if plan is None else plan
    return torch.segment_reduce(values[order],reduce='sum',lengths=lengths)

def conjugate_solver_representative(matrix,q,pbc):
    """Conjugate partners enter eigvalsh with the same rounding orientation.

    This conjugates the already assembled complete matrix, not the query or
    physical H returned by matrix(). Every eigenvalue and its mathematical
    derivative is unchanged. No outputs are averaged. Skip self-inverse axes.
    """
    reduced=torch.where(pbc,torch.remainder(q.double()+.5,1.)-.5,0.)
    nontrim=(reduced!=0)&(reduced.abs()!=.5)
    first=nontrim.to(torch.int64).argmax(-1,keepdim=True)
    flip=nontrim.any(-1)&(reduced.gather(-1,first).squeeze(-1)<0)
    return torch.where(flip[None,:,None,None],matrix.conj(),matrix)
