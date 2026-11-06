"""Input-only prediction: no band indices, occupied counts or numeric reference offsets."""
import argparse,json
from pathlib import Path
import torch
from .contract import INPUT_VERSION,OUTPUT_VERSION,AXIS,loads
from .data import encode_input,move_sample,safe_model_input
from .model import PeriodicNQSBandModel
from .physics import spin_condition_from_input

def main(argv=None):
    ap=argparse.ArgumentParser();ap.add_argument('--checkpoint',type=Path,required=True)
    ap.add_argument('--input',type=Path,required=True);ap.add_argument('--output',type=Path,required=True)
    ap.add_argument('--device',default='cpu');args=ap.parse_args(argv)
    checkpoint=torch.load(args.checkpoint,map_location='cpu',weights_only=True)
    if checkpoint.get('contract')!='relative-12slot-v1':raise ValueError('Old rank-conditioned checkpoints are not compatible')
    obj=loads(args.input.read_text('utf-8'))
    inp=loads(obj['input']) if 'input' in obj else obj  # outer output, if present, is never read
    device=torch.device(args.device);config=checkpoint['config']['model']
    model=PeriodicNQSBandModel(**config).to(device);model.load_state_dict(checkpoint['model']);model.eval()
    sample=move_sample(encode_input(inp,checkpoint['feature_schema'],config['cutoff']),device)
    with torch.no_grad():energies=model(safe_model_input(sample)).cpu()
    context=spin_condition_from_input(inp)
    mode=context['spin_mode'];channels=context['channel_ids']
    result=dict(schema_version=OUTPUT_VERSION,band_axis_semantics=AXIS,channel_ids=channels,spin_representation=mode,
        target_kind=inp['target_kind'],energy_reference=inp['band_request']['energy_reference'],
        selection_rule=inp['band_request']['selection_rule'],eigenvalues_ev=energies.tolist(),
        label_valid_mask=torch.ones_like(energies,dtype=torch.bool).tolist())
    with args.output.open('x',encoding='utf-8') as f:json.dump(result,f,ensure_ascii=False,separators=(',',':'))
    print(json.dumps(dict(output=str(args.output.resolve()),shape=list(energies.shape))))

if __name__=='__main__':main()
