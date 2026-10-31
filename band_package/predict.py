"""Standalone Perfumer-band model inference using an explicit v2 input-only JSON.

python band_package/predict.py --input request.json --out prediction.json
The selected checkpoint must match the application's pinned release identity.
"""
from pathlib import Path
import argparse
import json
import os
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', required=True, help='Complete perfumer-fixedbands-input-v1 JSON')
    parser.add_argument('--checkpoint', help='Optional path to the pinned release checkpoint')
    parser.add_argument('--device', default='cpu')
    parser.add_argument('--out', required=True)
    args = parser.parse_args()
    if args.checkpoint:
        os.environ['PERFUMER_BAND_CHECKPOINT'] = str(Path(args.checkpoint).resolve())
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agent/perfumer/python'))
    from band_infer import predict_bands
    from band_input_v2 import ordered_structure
    request = json.loads(Path(args.input).read_text(encoding='utf-8-sig'))
    result = predict_bands(ordered_structure(request), model_input=request, device=args.device)
    # Do not overwrite a user's existing scientific result.
    with Path(args.out).open('x', encoding='utf-8') as out:
        json.dump(result, out, ensure_ascii=False, allow_nan=False, indent=2)
    print(f'Wrote {args.out}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
