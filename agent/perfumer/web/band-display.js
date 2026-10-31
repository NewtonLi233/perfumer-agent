/* Shape-preserving connections through exact samples. No denoising or fitting. */
(function (root) {
  'use strict';
  const METHOD = 'segment-pchip-exact-knots-v1';
  const SUBDIVISIONS = 16;
  const copy = rows => rows.map(row => row.slice());
  const validMatrix = rows => Array.isArray(rows) && rows.length > 0 && Array.isArray(rows[0])
    && rows[0].length > 0 && rows.every(row => Array.isArray(row) && row.length === rows[0].length
      && row.every(Number.isFinite));

  // v2 predicts a caller-selected global rank window for each spin channel.
  // Labels must follow that window instead of restarting at zero or borrowing
  // the other spin's indices. Historical files can still carry explicit IDs.
  function bandIds(res, spinIndex, width) {
    const ranks=res?.requested_band_indices?.[spinIndex];
    if(Array.isArray(ranks)&&ranks.length===width&&ranks.every(value=>Number.isSafeInteger(value)&&value>0))
      return ranks.map(String);
    const saved=res?.band_ids;
    if(Array.isArray(saved)&&saved.length===width&&saved.every(value=>typeof value==='string'||Number.isFinite(value)))
      return saved.map(value=>String(value).slice(0,80));
    return Array.from({length:width},(_,index)=>String(index+1));
  }

  function endpointSlope(h0, h1, d0, d1) {
    const value = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
    if (Math.sign(value) !== Math.sign(d0)) return 0;
    if (Math.sign(d0) !== Math.sign(d1) && Math.abs(value) > 3 * Math.abs(d0)) return 3 * d0;
    return value;
  }

  // Fritsch–Butland PCHIP slopes: weighted harmonic interior derivatives and
  // one-sided, shape-limited endpoint derivatives. Coordinates need not be uniform.
  function slopes(x, y) {
    const count = x.length;
    if (count === 1) return [0];
    const h = x.slice(1).map((value, i) => value - x[i]);
    const d = h.map((step, i) => (y[i + 1] - y[i]) / step);
    if (count === 2) return [d[0], d[0]];
    const out = Array(count).fill(0);
    for (let i = 1; i < count - 1; i++) {
      if (d[i - 1] === 0 || d[i] === 0 || Math.sign(d[i - 1]) !== Math.sign(d[i])) continue;
      const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1];
      out[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    }
    out[0] = endpointSlope(h[0], h[1], d[0], d[1]);
    out[count - 1] = endpointSlope(h[count - 2], h[count - 3], d[count - 2], d[count - 3]);
    return out;
  }

  function partition(res, x, count) {
    const breaks = new Set((Array.isArray(res.segment_breaks) ? res.segment_breaks : [])
      .filter(i => Number.isInteger(i) && i > 0 && i < count));
    const anchors = new Set([0, count - 1]);
    for (const indices of Object.values(res.highsym_labels || {}))
      for (const i of Array.isArray(indices) ? indices : []) if (Number.isInteger(i) && i >= 0 && i < count) anchors.add(i);
    for (let i = 1; i < count; i++) if (!(x[i] > x[i - 1])) breaks.add(i);
    const k = res.kpoints_frac;
    if (Array.isArray(k) && k.length === count && k.every(row => Array.isArray(row) && row.length === 3 && row.every(Number.isFinite))) {
      const vectors = k.slice(1).map((row, i) => row.map((value, j) => value - k[i][j]));
      const lengths = vectors.map(row => Math.hypot(...row));
      for (let i = 0; i < lengths.length; i++) if (lengths[i] < 1e-10) breaks.add(i + 1);
      for (let i = 1; i < count - 1; i++) {
        if (breaks.has(i) || breaks.has(i + 1) || lengths[i - 1] < 1e-10 || lengths[i] < 1e-10) continue;
        const cosine = vectors[i - 1].reduce((sum, value, j) => sum + value * vectors[i][j], 0) / (lengths[i - 1] * lengths[i]);
        if (cosine < 1 - 1e-6) anchors.add(i); // Includes reversals and unlabelled path corners.
      }
    }
    const segments = [];
    let start = 0;
    for (let i = 1; i < count; i++) {
      if (breaks.has(i)) {
        if (!segments.length || segments[segments.length - 1][1] < i - 1) segments.push([start, i - 1]);
        start = i;
      }
      else if (anchors.has(i)) { segments.push([start, i]); start = i; }
    }
    if (!segments.length || segments[segments.length - 1][1] < count - 1) segments.push([start, count - 1]);
    return {segments, segmentBreaks: [...breaks].sort((a, b) => a - b), anchors: [...anchors].sort((a, b) => a - b)};
  }

  function compute(res, enabled = true, spinIndex = 0) {
    res = res || {};
    const spinCount = Math.max(Array.isArray(res.raw_eigenvalues_ev) ? res.raw_eigenvalues_ev.length : 0,
      Array.isArray(res.eigenvalues_ev) ? res.eigenvalues_ev.length : 0);
    const validSpin = Number.isInteger(spinIndex) && spinIndex >= 0 && (spinIndex < spinCount || (spinCount === 0 && spinIndex === 0));
    const raw = validSpin ? res.raw_eigenvalues_ev?.[spinIndex] : undefined;
    const saved = validSpin ? res.eigenvalues_ev?.[spinIndex] : undefined;
    const explicitRaw = validMatrix(raw), legacy = res.smoothed === true && !explicitRaw;
    const source = explicitRaw ? raw : saved;
    const base = {values: validMatrix(source) ? copy(source) : [], smoothed: false, interpolated: false,
      method: 'linear', reason: 'disabled', spinIndex, spinCount,
      rawAvailable: !legacy && validMatrix(source), warnings: [], segments: [], segmentBreaks: [],
      curveX: [], curveValues: [], curveBreaks: [], curveKnotIndices: [], curveSegmentRanges: [],
      generated_samples: 0, sample_values_unchanged: true, band_columns_unchanged: true,
      changed_points: 0, changed_values: 0, max_change_ev: 0,
      analysis_source: res.analysis_source || (legacy ? 'legacy saved analysis; raw source unverified' : 'saved raw prediction analysis')};
    if (!validSpin) return {...base, reason: 'invalid_spin_channel', warnings: ['invalid_spin_channel']};
    if (!validMatrix(source)) return {...base, reason: 'invalid_eigenvalues', warnings: ['invalid_eigenvalues']};
    const count = source.length, width = source[0].length, x = res.kpath_x;
    const validAxis = Array.isArray(x) && x.length === count && x.every(Number.isFinite);
    if (validAxis) {
      Object.assign(base, partition(res, x, count));
      base.curveX = x.slice(); base.curveValues = copy(source); base.curveBreaks = base.segmentBreaks.slice();
      base.curveKnotIndices = source.map((_, i) => i); base.curveSegmentRanges = base.segments.map(pair => pair.slice());
    }
    if (legacy) return {...base, legacySmoothed: true, method: 'linear_saved_legacy',
      reason: 'legacy_smoothed_raw_unavailable', warnings: ['legacy_smoothed_raw_unavailable']};
    if (!enabled) return base;
    if (!validAxis)
      return {...base, reason: 'invalid_kpath_axis', warnings: ['invalid_kpath_axis']};
    const curveX = [], curveValues = [], curveBreaks = [], knotIndices = Array(count).fill(null), ranges = [];
    const breakSet = new Set(base.segmentBreaks);
    let numericalFallback = false;
    function appendKnot(index) {
      knotIndices[index] = curveX.length;
      curveX.push(x[index]); curveValues.push(source[index].slice()); // Exact original numbers, not Hermite evaluation.
    }
    for (const [a, b] of base.segments) {
      if (knotIndices[a] === null) {
        if (curveX.length && breakSet.has(a)) curveBreaks.push(curveX.length);
        appendKnot(a);
      }
      const rangeStart = knotIndices[a];
      const length = x[b] - x[a];
      const localX = x.slice(a, b + 1).map(value => (value - x[a]) / (length || 1));
      const derivatives = Array.from({length: width}, (_, band) => slopes(localX, source.slice(a, b + 1).map(row => row[band])));
      for (let i = a; i < b; i++) {
        const local = i - a, step = localX[local + 1] - localX[local];
        for (let subdivision = 1; subdivision < SUBDIVISIONS; subdivision++) {
          const t = subdivision / SUBDIVISIONS, t2 = t * t, t3 = t2 * t;
          const xi = (1 - t) * x[i] + t * x[i + 1];
          // Extremely close floating-point x samples may have no representable
          // interior coordinate. Keep the exact knots and omit that added point.
          if (!(xi > x[i] && xi < x[i + 1]) || xi <= curveX[curveX.length - 1]) continue;
          const row = source[i].map((left, band) => {
            const right = source[i + 1][band];
            let value = (2 * t3 - 3 * t2 + 1) * left + (t3 - 2 * t2 + t) * step * derivatives[band][local]
              + (-2 * t3 + 3 * t2) * right + (t3 - t2) * step * derivatives[band][local + 1];
            if (!Number.isFinite(value)) {numericalFallback = true; value = (1 - t) * left + t * right;}
            // PCHIP is interval-bounded mathematically; guard numerical roundoff
            // for generated samples only. The actual samples are never touched.
            return Math.max(Math.min(left, right), Math.min(Math.max(left, right), value));
          });
          curveX.push(xi); curveValues.push(row);
        }
        appendKnot(i + 1);
      }
      ranges.push([rangeStart, curveX.length - 1]);
    }
    Object.assign(base, {curveX, curveValues, curveBreaks, curveKnotIndices: knotIndices, curveSegmentRanges: ranges,
      generated_samples: curveX.length - count, interpolated: curveX.length > count, smoothed: curveX.length > count,
      method: curveX.length > count ? METHOD : 'linear', reason: curveX.length > count ? 'display_interpolated' : 'no_interpolation_intervals'});
    if (numericalFallback) base.warnings.push('numerical_linear_fallback');
    return base;
  }

  // Only the annotations are packed. Sample coordinates, segment breaks and
  // energies retain their exact values, including discontinuous shared ends.
  function layoutLabels(res, {width, left=72, right=28, measure, gap=9, lineHeight=24}={}) {
    if (!(width>0) || typeof measure!=='function') return {labels:[],rows:0,height:0};
    const x=Array.isArray(res?.kpath_x)?res.kpath_x:[], maximum=Math.max(0,...x.filter(Number.isFinite))||1;
    const points=[];
    for(const [name,indices] of Object.entries(res?.highsym_labels||{}))
      for(const index of Array.isArray(indices)?indices:[])if(Number.isInteger(index)&&Number.isFinite(x[index]))
        points.push({x:x[index],index,name:name==='Gamma'||name==='G'?'Γ':String(name)});
    points.sort((a,b)=>a.x-b.x||a.index-b.index);
    const groups=[];
    for(const point of points){
      let group=groups.at(-1);
      if(!group||group.x!==point.x){group={x:point.x,names:[]};groups.push(group);}
      if(!group.names.includes(point.name))group.names.push(point.name);
    }
    const occupied=[],labels=[],available=Math.max(1,width-12),maximumLabelWidth=Math.min(160,available);
    for(const group of groups){
      const text=group.names.join(' | '),lines=[];let line='';
      for(const character of Array.from(text)){
        if(line&&measure(line+character)>maximumLabelWidth){lines.push(line);line='';}
        line+=character;
      }
      if(line)lines.push(line);
      const labelWidth=Math.min(available,Math.max(1,...lines.map(measure))),anchor=left+group.x/maximum*Math.max(0,width-left-right);
      const start=Math.max(6,Math.min(width-6-labelWidth,anchor-labelWidth/2)),end=start+labelWidth;
      let row=0;
      while(lines.some((_,offset)=>(occupied[row+offset]||[]).some(item=>start<item.end+gap&&end+gap>item.start)))row++;
      for(let offset=0;offset<lines.length;offset++)(occupied[row+offset]||=[]).push({start,end});
      labels.push({text,lines,x:group.x,anchor,left:start,width:labelWidth,top:row*lineHeight,height:lines.length*lineHeight,row});
    }
    return {labels,rows:occupied.length,height:occupied.length*lineHeight};
  }

  const fixedRanks=res=>res?.band_axis_semantics==='fixed_global_energy_rank'
    ||res?.spectral_contract?.selection_rule==='fixed_global_energy_rank'
    ||res?.model_provenance?.output_semantics==='fixed_global_energy_rank'
    ||res?.analysis?.rank_order?.intended==='fixed_global_energy_rank';

  // Recalculate historical analyses from the same original columns as new runs.
  // Rank inversions remain diagnostic; group extrema require no sorting.
  function assess(res={}){
    const valid=channels=>Array.isArray(channels)&&[1,2].includes(channels.length)
      &&channels.every(rows=>validMatrix(rows)&&rows[0].length===12&&rows.length===channels[0].length);
    const raw=valid(res.raw_eigenvalues_ev)?res.raw_eigenvalues_ev:null;
    const channels=raw||res.eigenvalues_ev,convention=res.convention==='vbm'?'vb':res.convention,fixed=fixedRanks(res);
    function metrics(gap){return fixed?{nominalGap:gap,bandGap:null,bandOverlap:null,requestedGroupSeparation:true,
      classification:'requested_group_separation'}:{nominalGap:gap,bandGap:gap>1e-6?gap:null,bandOverlap:gap< -1e-6?-gap:null,
      classification:gap>1e-6?'predicted_positive_gap':gap< -1e-6?'predicted_band_overlap':'predicted_near_zero'};}
    if(convention!==undefined&&!['vb','fermi'].includes(convention))return {status:'unavailable'};
    if((res.smoothed===true&&!raw)||channels===undefined){
      const saved=res.analysis||{},out={status:'saved',source:'saved_analysis',reference:'model_reference_zero'};
      if(convention==='fermi'&&Number.isFinite(saved.n_channels_crossing_model_zero))out.crossings=saved.n_channels_crossing_model_zero;
      else if(convention!=='fermi'&&Number.isFinite(saved.nominal_indirect_gap_ev))Object.assign(out,metrics(saved.nominal_indirect_gap_ev));
      else if(!fixed&&convention!=='fermi'&&Number.isFinite(saved.band_gap_ev))out.bandGap=saved.band_gap_ev;
      return out;
    }
    if(!valid(channels)||!['vb','fermi'].includes(convention))return {status:'unavailable'};
    let violations=0,vbm=-Infinity,cbm=Infinity,crossings=0;
    for(const rows of channels){
      for(const row of rows){for(let band=0;band<11;band++)if(row[band]>row[band+1]+1e-6)violations++;for(let band=0;band<6;band++)vbm=Math.max(vbm,row[band]);for(let band=6;band<12;band++)cbm=Math.min(cbm,row[band]);}
      for(let band=0;band<12;band++)if(rows.some(row=>row[band]<=0)&&rows.some(row=>row[band]>=0))crossings++;
    }
    return {status:'predicted',source:'raw_model_samples',violations,reference:'model_reference_zero',
      ...(convention==='vb'?metrics(cbm-vbm):{crossings,classification:'reference_zero_crossings'})};
  }
  root.PerfumerBandDisplay = Object.freeze({compute,layoutLabels,assess,bandIds,fixedRanks});
})(typeof window === 'undefined' ? globalThis : window);
