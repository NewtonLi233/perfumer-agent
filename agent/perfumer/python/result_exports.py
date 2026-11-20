"""Export standard files from recorded results; never rerun a calculation."""
import csv
import json
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from ase.io import write
from structures import to_atoms
from atomic_motion import analyze_result, qe_verified


def export_result(tool, result, workspace, export_id):
    ws = Path(workspace).resolve()
    folder = ws / 'exports' / Path(export_id).name
    files = []
    model_label = result.get('model_version') or 'Perfumer-band model'
    if model_label == 'pooled_point_lr1e4_final':
        model_label = 'Perfumer-band model'

    def add(file, label, description, **metadata):
        file = Path(file).resolve()
        if file.is_relative_to(ws) and file.is_file():
            if file.name in {'ml_bands.csv', 'ml_bands.json'}:
                metadata['model_version'] = model_label
            files.append(dict(path=file.relative_to(ws).as_posix(), filename=file.name,
                              label=label, description=description, bytes=file.stat().st_size, **metadata))

    def save_json(name, value, label, description):
        p = folder / name
        p.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
        add(p, label, description)

    def save_structure(structure, stem, label):
        atoms = to_atoms(structure)
        write(str(folder / (stem + '.cif')), atoms, format='cif')
        write(str(folder / (stem + '.vasp')), atoms, format='vasp', direct=True, vasp5=True, sort=True)
        add(folder / (stem + '.cif'), label + ' CIF', '标准晶体结构，可用 VESTA、ASE 等打开')
        add(folder / (stem + '.vasp'), label + ' POSCAR', 'VASP 5 POSCAR 格式，分数坐标；保存为 POSCAR 即可使用')
        save_json(stem + '.json', structure, label + ' JSON', '完整晶胞、坐标和周期性标记；适合再次导入 Agent')

    if tool not in {'prepare_structure', 'build_heterostructure', 'make_supercell', 'relax_structure', 'predict_band_structure'}:
        return result
    folder.mkdir(parents=True, exist_ok=True)
    if tool == 'prepare_structure':
        save_structure(result['structure'], 'prepared_monolayer', '制备后的单层（弛豫前）')
    elif tool == 'build_heterostructure':
        save_structure(result['structure'], 'heterostructure', '堆叠后的异质结（弛豫前）')
    elif tool == 'make_supercell':
        save_structure(result['structure'], 'supercell', '超胞结构')
    elif tool == 'relax_structure':
        frames = result.pop('_internal_motion_frames', None)
        if isinstance(result.get('qe'), dict):
            result['qe'].pop('_internal_motion_frames', None)
        result['atomic_motion'] = analyze_result(result, frames)
        motion = result['atomic_motion']
        verified = qe_verified(result)
        label = 'QE 最终弛豫结构' if verified else '候选结构（未通过 QE 收敛验证）'
        stem = 'qe_relaxed_structure' if verified else 'unverified_candidate_structure'
        if result.get('relaxed_structure'):
            save_structure(result['relaxed_structure'], stem, label)
        p = folder / 'relaxation_trajectory.csv'
        with p.open('w', encoding='utf-8', newline='') as handle:
            writer = csv.writer(handle)
            writer.writerow(['step', 'phase', 'energy_eV', 'max_atomic_force_eV_per_A'])
            for row in result.get('trajectory', []):
                writer.writerow([row.get(k) for k in ['step', 'phase', 'energy_ev', 'fmax_ev_per_A']])
        add(p, '弛豫轨迹 CSV', '逐步能量与最大原子力；' + result.get('model', {}).get('model_version', 'Perfumer-relax model') + ' 和 QE 能量基准不同')
        save_json('atomic_displacements.json', motion, '原子位移 JSON',
                  '按原始原子顺序匹配的总过程及各阶段净位移、方向和真实记录的位移统计；含可用性与验证状态')
        p = folder / 'atomic_displacements.csv'
        with p.open('w', encoding='utf-8', newline='') as handle:
            writer = csv.writer(handle)
            writer.writerow(['stage', 'target', 'verified', 'atom_index', 'element', 'displacement_A', 'direction_status']
                + [f'{prefix}_{axis}_A' for prefix in ['start', 'end', 'end_unwrapped', 'displacement'] for axis in ['x', 'y', 'z']]
                + [f'unit_direction_{axis}' for axis in ['x', 'y', 'z']])
            for stage in motion['stages']:
                for atom in stage['atoms']:
                    writer.writerow([stage['id'], stage['target'], stage['verified'], atom['index'], atom['element'],
                        atom['displacement_A'], atom['direction_status'], *atom['start_cart_A'], *atom['end_cart_A'],
                        *atom['end_unwrapped_cart_A'], *atom['displacement_cart_A'], *atom['unit_direction_cart']])
        add(p, '原子位移 CSV', '每个原子的前后笛卡尔坐标、最邻近终点、净位移长度和单位方向；候选结构有明确标记')
        if motion['available'] and motion['trajectory_available'] and frames:
            save_json('atomic_motion_trajectory.json', dict(version=1, unit='angstrom', coordinate_type='cartesian',
                sampling='actual AI optimizer snapshots and QE energy/force evaluations; phase-local steps; no interpolation',
                frames=frames), '原子坐标轨迹 JSON', '实际记录的每步原子坐标、晶胞和周期性；未插值，未补造旧轨迹')
            p = folder / 'atomic_motion_trajectory.csv'
            with p.open('w', encoding='utf-8', newline='') as handle:
                writer = csv.writer(handle)
                writer.writerow(['phase', 'step', 'atom_index', 'element', 'x_A', 'y_A', 'z_A'])
                for frame in frames:
                    for index, (symbol, xyz) in enumerate(zip(frame['elements'], frame['positions_cart_A'])):
                        writer.writerow([frame['phase'], frame['step'], index + 1, symbol, *xyz])
            add(p, '原子坐标轨迹 CSV', '逐阶段、逐真实记录步骤、逐原子的笛卡尔坐标；适合分析或制作动画')
        save_json('relaxation_result.json', {k: v for k, v in result.items() if k not in {'downloads', 'artifact_urls'}},
                  '完整弛豫结果 JSON', '收敛状态、参数、各阶段轨迹和结构')
        names = {'input': ('QE 输入文件', 'pw.x 的实际 relax 输入'),
                 'output': ('QE 输出日志', '实际能量、受力与收敛记录'),
                 'settings': ('QE 运行参数 JSON', '赝势、截断能、k 网格和运行设置')}
        for key, (label, description) in names.items():
            if result.get('artifacts', {}).get(key):
                add(ws / result['artifacts'][key], label, description)
    elif tool == 'predict_band_structure':
        # Re-exports derive current semantics from the available samples, never
        # repeat historical fixed-column/clamped gap claims.
        from band_analysis import analyse_bands
        source = result.get('raw_eigenvalues_ev') or result.get('eigenvalues_ev')
        if source and not (result.get('smoothed') and not result.get('raw_eigenvalues_ev')):
            fixed = (result.get('band_axis_semantics') == 'fixed_global_energy_rank'
                or result.get('spectral_contract', {}).get('selection_rule') == 'fixed_global_energy_rank'
                or result.get('model_provenance', {}).get('output_semantics') == 'fixed_global_energy_rank')
            fixed_ranks = result.get('requested_band_indices') if fixed else None
            convention = 'vb' if result.get('convention') in (None, 'vb', 'vbm') else result.get('convention')
            result['analysis'] = analyse_bands(source, convention, fixed_ranks=fixed_ranks, kpath={
                'labels': result.get('highsym_labels') or {}, 'x': result.get('kpath_x'),
                'breaks': result.get('segment_breaks') or [], 'kpoints': result.get('kpoints_frac')})
            result['band_axis_semantics'] = 'fixed_global_energy_rank' if fixed_ranks is not None else 'predicted_nominal_energy_rank_columns'
            result['intended_band_axis_semantics'] = 'fixed_global_energy_rank' if fixed_ranks is not None else 'energy_rank_at_each_k'
            result['analysis_source'] = 'model output at the sampled k points'
            result.pop('note', None)
            if 'spin_channels' in result['analysis']:
                result['analysis_by_spin'] = result['analysis']['spin_channels']
        reused_input = result.pop('library_model_input', None)
        if reused_input is not None:
            save_json('reused_model_input.json', reused_input, '复用的材料库输入 JSON',
                      '原始结构、k 路径和已知物理条件；MP/VASP 来源；不含参考能带答案，不是 QE 输入文件')
        p = folder / 'ml_bands.csv'
        with p.open('w', encoding='utf-8', newline='') as handle:
            writer = csv.writer(handle)
            raw = result.get('raw_eigenvalues_ev')
            bands = raw if isinstance(raw, list) and raw else result['eigenvalues_ev']
            width = len(bands[0][0])
            writer.writerow(['spin', 'k_index', 'kx_frac', 'ky_frac', 'kz_frac', 'path_distance']
                            + [f'band_{i}_eV' for i in range(width)])
            for spin, rows in enumerate(bands):
                for i, energies in enumerate(rows):
                    writer.writerow([spin, i, *result['kpoints_frac'][i], result['kpath_x'][i], *energies])
        unit = result.get('kpath_x_unit', '历史结果，请以 JSON 中的定义为准')
        legacy_smoothed = bool(result.get('smoothed') and not (isinstance(raw, list) and raw))
        source = '历史平滑数据（原始预测不可恢复）' if legacy_smoothed else '原始采样预测能量；图中平滑仅连接采样点，不修改任何预测值或分析'
        add(p, model_label + ' 能带数据 CSV', f'{source}；可导入绘图软件；路径距离单位：{unit}；不含显式 SOC',
            data_source='legacy_smoothed_unrecoverable' if legacy_smoothed else 'raw_predictions')
        save_json('ml_bands.json', {k: v for k, v in result.items() if k not in {'downloads', 'artifact_urls'}},
                  model_label + ' 能带完整结果 JSON',
                  '原始采样 k 点、预测能量、分析和输入结构；连线插值不作为新的预测点导出；旧滤波结果保留可用原始副本及来源说明；不是 QE 能带计算')
    result['downloads'] = files
    return result


if __name__ == '__main__':
    import sys
    # Used to export already-recorded results without loading MACE or starting QE.
    request = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
    result = export_result(request['tool'], request['result'], request['workspace'], request['export_id'])
    Path(request['output']).write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')
