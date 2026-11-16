/* Pure display data: preserve recorded samples and independent phase references. */
(function (root) {
  'use strict';

  const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const force = value => finite(value) !== null && value >= 0 ? value : null;
  const count = value => Number.isInteger(value) && value >= 0 ? value : null;
  const phaseId = phase => {
    if (['ai', 'qe', 'refine'].includes(phase?.id)) return phase.id;
    const name = String(phase?.name || '');
    if (/\bQE\b|Quantum\s*ESPRESSO/i.test(name)) return 'qe';
    if (/traditional|refin(?:e|ement)|传统/i.test(name)) return 'refine';
    if (/\bAI\b|\bMACE\b|Perfumer[- ]relax/i.test(name)) return 'ai';
    return null;
  };

  function phasePoints(rows, id, separateQE) {
    let energyReference = null;
    return rows.map((row, index) => {
      const energy = finite(row?.energy_ev);
      if (energyReference === null && energy !== null) energyReference = energy;
      const recordedStep = count(row?.step);
      const step = id === 'ai' ? (recordedStep ?? index)
        : id === 'qe' ? (separateQE && recordedStep !== null ? recordedStep + 1 : index + 1)
          : index;
      return {step, energy, deltaEnergy: energy === null ? null : energy - energyReference,
        force: force(row?.fmax_ev_per_A)};
    });
  }

  function buildModel(result) {
    const res = result && typeof result === 'object' ? result : {};
    const qe = res.qe && typeof res.qe === 'object' ? res.qe : null;
    const modern = !!qe || /Quantum\s*ESPRESSO/i.test(String(res.engine || ''));
    const trajectory = Array.isArray(res.trajectory) ? res.trajectory : [];
    const metadata = new Map();
    for (const phase of Array.isArray(res.phases) ? res.phases : []) {
      const id = phaseId(phase);
      if (id && !metadata.has(id)) metadata.set(id, phase);
    }
    const separateQE = Array.isArray(qe?.trajectory) && qe.trajectory.length > 0;
    const rows = {
      ai: trajectory.filter(point => point && (point.phase === 'ai' || !point.phase)),
      qe: separateQE ? qe.trajectory : trajectory.filter(point => point?.phase === 'qe'),
      refine: trajectory.filter(point => point?.phase === 'refine'),
    };
    const phaseList = [];
    for (const id of ['ai', 'qe', 'refine']) {
      const meta = metadata.get(id) || {};
      if (!rows[id].length && !metadata.has(id) && !(id === 'qe' && qe)) continue;
      const points = phasePoints(rows[id], id, separateQE);
      const energies = points.map(point => point.energy).filter(value => value !== null);
      // Stage-specific deltas only. A missing QE energy never falls back to an
      // AI energy or the legacy combined energy_change_ev field.
      const recordedDelta = energies.length ? energies.at(-1) - energies[0] : null;
      const reportedDelta = finite(meta.energy_change_ev)
        ?? (id === 'ai' ? finite(res.ai_energy_change_ev)
          : id === 'qe' ? finite(qe?.energy_change_ev) ?? finite(res.qe_energy_change_ev) : null);
      phaseList.push({id, axisKind: id === 'qe' ? 'evaluation' : id === 'refine' ? 'record' : 'step',
        steps: count(meta.steps) ?? (id === 'qe' ? count(qe?.steps) : null),
        converged: typeof meta.converged === 'boolean' ? meta.converged
          : id === 'qe' ? qe?.converged === true : id === 'ai' ? res.ai_converged === true : false,
        targetForce: force(meta.fmax_target_ev_per_A)
          ?? (id === 'qe' ? force(res.fmax_target_ev_per_A) : null),
        points, energyChange: recordedDelta ?? reportedDelta});
    }
    return {modern, converged: res.converged === true,
      finalForce: force(res.fmax_final_ev_per_A), targetForce: force(res.fmax_target_ev_per_A), phaseList};
  }

  root.PerfumerRelax = Object.freeze({buildModel});
})(typeof window !== 'undefined' ? window : globalThis);
