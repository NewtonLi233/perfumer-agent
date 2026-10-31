"""Typed validation for the delivered TRAIN-fitted version-2 feature schema."""
from __future__ import annotations
import math
from numbers import Real
from bandgnn.data import DataValidationError, encode_features, extract_physics


def validate_leaves(leaves, schema):
    fields = {field['name']: field for field in schema['fields']}
    for name, (value, known) in leaves.items():
        if not known:
            continue
        if name not in fields:
            raise DataValidationError(f'Known feature missing from frozen v2 schema: {name}')
        semantic = fields[name].get('semantic_type')
        checks = {
            'string': isinstance(value, str),
            'boolean': type(value) is bool,
            'integer': type(value) is int,
            'number': isinstance(value, Real) and not isinstance(value, bool) and math.isfinite(value),
        }
        if semantic not in checks or not checks[semantic]:
            raise DataValidationError(f'{name}: expected {semantic}, found {value!r}')


def validate_input_types(inp, schema):
    if schema.get('version') != 2:
        raise DataValidationError('Curated run requires delivered feature schema version 2')
    global_leaves, node_leaves = extract_physics(inp)
    validate_leaves(global_leaves, schema['global'])
    for leaves in node_leaves:
        validate_leaves(leaves, schema['node'])
    return global_leaves, node_leaves


def encode_v2(leaves, schema):
    validate_leaves(leaves, schema)
    return encode_features(leaves, schema)
