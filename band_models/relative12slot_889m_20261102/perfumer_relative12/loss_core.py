"""Original masked spectral loss core, with the new slot-only contract."""

from collections.abc import Mapping
import torch
from torch import Tensor
from .contract import SPECTRAL_CONTRACT

def _mean(values: Tensor, valid: Tensor) -> Tensor:
    return torch.where(valid, values, 0.0).sum() / valid.sum().clamp_min(1)

def _check(condition: Tensor, message: str, asynchronous: bool = False) -> None:
    if asynchronous and condition.is_cuda and hasattr(torch, "_assert_async"):
        torch._assert_async(condition, message)
    elif not bool(condition):
        raise ValueError(message)

def _validate(prediction: Tensor, sample: Mapping, *, asynchronous: bool = False) -> tuple[Tensor, Tensor, Tensor]:
    _check_contract(sample)
    target, mask = sample["y"], sample["label_mask"]
    if (prediction.ndim != 3 or prediction.shape[-1] != 12 or min(prediction.shape[:2]) < 1
            or target.shape != prediction.shape or mask.shape != prediction.shape):
        raise ValueError("Expected equal nonempty [S,K,12] prediction, target and label_mask")
    if mask.dtype != torch.bool:
        raise ValueError("label_mask must be boolean")
    mask = mask.to(device=prediction.device)
    target = target.to(device=prediction.device, dtype=torch.float32)
    _check(mask.any(), "Each material requires at least one valid label", asynchronous)
    input_valid = sample.get("input_valid_mask", torch.ones_like(mask))
    input_valid = torch.as_tensor(input_valid, device=prediction.device, dtype=torch.bool)
    if input_valid.shape == prediction.shape[:2]:
        input_valid = input_valid[..., None].expand_as(mask)
    if input_valid.shape != mask.shape:
        raise ValueError("input_valid_mask must have shape [S,K] or [S,K,12]")
    _check((~mask | input_valid).all(), "Valid supervision cannot refer to an invalid input query", asynchronous)
    _check((torch.isfinite(prediction) | ~input_valid).all(), "Every input-valid prediction must be finite", asynchronous)
    _check((torch.isfinite(target) | ~mask).all(), "Valid target energies must be finite", asynchronous)
    # Non-adjacent valid ranks must also retain their declared ordering when
    # intermediate labels are missing.  Predictions are never re-sorted here.
    prefix_max = target.masked_fill(~mask, -torch.inf).cummax(-1).values
    ordered = (prefix_max[..., :-1] <= target[..., 1:] + 1e-5) | ~mask[..., 1:]
    _check(ordered.all(), "Fixed energy-rank targets must be ascending; trajectory labels are incompatible", asynchronous)
    return torch.where(mask, prediction.float(), 0.0), torch.where(mask, target, 0.0), mask

def _check_contract(sample):
    if sample.get("spectral_contract") != SPECTRAL_CONTRACT:
        raise ValueError("Relative twelve-slot labels required")
