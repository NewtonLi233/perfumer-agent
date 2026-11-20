# Perfumer 1.5.6

This release rebuilds six screens of the workspace from the interface audit of
1.5.4: the run process in the conversation, a step that did not succeed, the
band pane, the result picker and heading, the relaxation pane, and the smallest
window. The scientific models, the calculations and stored conversations are
unchanged from 1.5.5; conversations saved by earlier versions are shown in the
new form.

## Run process in the conversation

The tool calls of a turn are one timeline card. Each step is a row with

- a status dot: a tick when it completed, a red cross when it did not succeed,
  an amber mark for a relaxation that stopped before convergence, a grey dash
  when it was cancelled, and a spinner while it runs;
- a title that names the material, for example `Perfumer-band model · GaAs` or
  `Perfumer-relax model → Quantum ESPRESSO · MoS₂`. Before the result is known
  the title shows the file or name the step was given; a stack is named by its
  layers (`MoSe₂/WSe₂`);
- the time the step took (`12 s`, `1 min 31 s`), read from the recorded events,
  so saved conversations show it too;
- its result as a whole sentence. The sentence is no longer cut off, and it no
  longer repeats the model name that the title carries.

While a turn runs, the card shows the step in progress with its elapsed time
and its live progress text (for example the current Quantum ESPRESSO energy
evaluation); opening the group lists every step so far. Once the assistant
answers, the group closes to a pill that reads "View activity" with its number
of steps.

## A step that did not succeed

The row states the cause in plain words and the next step, in Chinese and in
English, for the errors the tools report by code: a cell with fewer than twelve
valence electrons, Quantum ESPRESSO not installed or not starting, a structure
file that is missing or cannot be read, partially occupied sites, overlapping
atoms, a k path that cannot be read, layers that cannot be stacked, supercell
settings, and memory or queue limits. Example:

    Si₂ 晶胞只有 8 个价电子，Perfumer-band model 需要至少 12 个（6 条占据带）。
    下一步：换用原子更多的晶胞，例如 2×2×2 超胞。

The worker's own message is kept under "Raw message" in the opened row. An
error without a code is shown in the worker's words.

A turn that the assistant answered reads "Completed · 1 unsuccessful" above its
steps and "Worked for 0:28" on its divider. Earlier versions marked such a turn
"Failed"; conversations saved by them are shown as completed as well, unless
the run itself ended with an error.

## Band pane

- One headline: `1.447 eV · direct gap · semiconductor`. A metal reads
  `Metal · bands 9, 10 cross the Fermi level`; overlapping bands read
  `No band gap · semimetal or metal`.
- The other facts follow in one line of small text: the band and k point of the
  valence band maximum and conduction band minimum, the smallest direct gap of
  an indirect result, the gap wavelength, the path with its number of k points
  (a jump in the path is written `K | U`), and the energy zero.
- The plot fills the height that is left under these lines, so the whole plot
  is visible without scrolling in a 1280×800 window. "Calculation details"
  sits at the right of the controls and opens above the plot.
- The y axis is labelled E − E_VBM (eV) when the zero is the valence band
  maximum and E − E_F (eV) for the Fermi convention. When the plot was shifted
  to the valence band maximum, the facts give the model's own value of it
  (`VBM (model value +0.312 eV)`).
- VBM and CBM markers at an end of the path, as when both edges are at Γ, are
  labelled towards the inside of the plot and no longer sit on the axis ticks.
- With two spin channels the headline and facts describe both channels, and
  one line under the spin selector describes the channel that is shown.

## Result picker and heading

Every entry follows one scheme: its number, the material, what was calculated,
what distinguishes it, and the outcome when it is anything other than
completed.

    3. GaAs — Band prediction · unrelaxed
    4. GaAs — Band prediction · two spin channels · unrelaxed
    6. MoS₂ · MoS2_slab — Band prediction · QE-relaxed
    7. MoSSe · Candidate 02
    11. MoS₂ · MoS2_stretched — Structure relaxation

The rules of 1.5.5 are kept: cation-first formulas, stacks named by their
layers and stacking, candidates with the number of their candidate file, and
the spin, geometry and custom-path qualifiers, which a band entry now always
shows. The number of k points is added only where the same material was
calculated with different sampling. A structure that the workers named
themselves (`structure_monolayer`) is listed by its formula. The download list
in the conversation uses the same words.

Under the picker, the heading with its status badge, then the cell contents,
the source and "Calculation record details", take two compact lines. A source
that only repeats the name is not listed.

## Relaxation pane

When Quantum ESPRESSO was started and returned no step, the summary says
"Quantum ESPRESSO did not start" in red and points to Settings > Dependencies &
models; the step in the conversation says the same. When the model phase
stopped before its force target, the summary says that Quantum ESPRESSO has not
run and gives the force and the target. The first phase shows its force target
line, and a record whose forces are zero by symmetry has a plain axis.

## Smallest window

At 1024×700 the Results tabs fit without a horizontal scrollbar: the selected
tab keeps its text and the others show their icons, each with its name as a
tooltip. The tab row switches to this form whenever its labels would not fit,
in either language and at any position of the divider.

With two spin channels, or an indirect gap with its extra facts, the band plot
keeps a minimum height at 1024×700 and its pane scrolls by a few lines; at
1280×800 and above it is whole.

## Checks

The interface was checked in Chinese and in English at 1500×1000, 1280×800 and
1024×700 on calculations run for this release (MoS₂ and GaAs band predictions,
a prediction with two spin channels, a Quantum ESPRESSO relaxation with three
ionic steps, a relaxation whose Quantum ESPRESSO could not start, four
substituted candidates) and on a conversation saved by 1.5.4. The new
`desktop/tests/workspace-interface-e2e.cjs` checks the six screens in the
Electron renderer.
