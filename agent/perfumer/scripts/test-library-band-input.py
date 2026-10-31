"""V2 library migration contract regression, without private corpus or targets.

The former descriptor-array equivalence test applied only to split-point v1.
V2 must preserve archived known conditions/path while requiring explicit fixed
one-based global ranks; per-k Fermi labels never become inference inputs.
"""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('band_v2_contract_tests', Path(__file__).with_name('test-band-v2.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
suite = unittest.TestSuite(module.Contract(name) for name in (
    'test_snapshot_is_checkpoint_pinned_and_model_input_has_no_targets',
    'test_legacy_library_input_needs_explicit_window_and_preserves_known_conditions',
    'test_missing_window_reference_and_invalid_ranks_fail_before_weights',
    'test_soc_and_stale_geometry_are_not_silently_changed'))
result = unittest.TextTestRunner(verbosity=2).run(suite)
raise SystemExit(not result.wasSuccessful())
