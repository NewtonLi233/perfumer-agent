# Perfumer 1.5.4

This release reports band structures as band gaps, moves Settings into its own
window and continues the 1.5.3 interface refresh. Scientific models and stored
conversations are unchanged from 1.5.3.

## Band gaps

Every band prediction gives the band gap in eV and whether it is direct or
indirect; the band number and k point of the valence band maximum and of the
conduction band minimum, named as a labelled high-symmetry point or as a
position between two of them; the smallest direct gap and where it lies; the
wavelength that corresponds to the gap; and the electronic character (metal,
semimetal, narrow-gap semiconductor, semiconductor, wide-gap semiconductor or
insulator). Metals list the bands that cross the Fermi level. One analysis
(`perfumer-band-analysis-v4`) runs in the worker, in the local service and in
the workspace; saved results are recomputed from their sampled energies.
Candidate screening ranks candidates against a requested gap or metallicity.

The band model predicts the six highest occupied and six lowest empty bands. A
cell with fewer than twelve valence electrons has fewer than six occupied bands,
so it is not predicted; the message gives the cell's electrons and occupied
bands. Previously such cells returned a window starting at band 1 whose
separation was not the gap; the two-atom Si cell, for example, gave -0.59 eV.
A zinc-blende GaAs example is included and replaces Si on the start page.

Checked with the installed model on primitive cells along the standard paths:
GaAs 0.64 eV direct at Γ, NaCl 4.83 eV direct at Γ, MgO 4.11 eV indirect, GeSi
0.24 eV indirect with the VBM at Γ.

## Answers

The assistant reports a band structure in a fixed order: the gap and its type,
the band edges with their bands and k points, the electronic character, and two
to four properties that follow from the gap. The system prompt is less than half
its former length and states what to do. After a prediction the assistant
receives one summary sentence and the key numbers instead of the full analysis
record. Caveat sentences were removed from the system prompt, tool descriptions,
result files, Results and the start-page examples.

## Results

The band view shows the gap, type, band edges, smallest direct gap, gap
wavelength and character above the plot and marks the VBM and CBM on their
bands. Calculation details list the model, version, geometry, energy zero, band
numbers, valence electrons and spin treatment, then the selection record and
checksums. Generated candidates, and calculations on their structure files, are
named by their chemical formula alone in the usual order, for example `Ga₂AsP`.

## Settings and workspace

Settings opens in its own window, like Dependencies and models, with the window
controls at the upper left, categories on the left and content on the right.
Saving applies the settings to the workspace and closes the window. Memory and
files, Archived conversations, Import conversation and Dependencies and models
moved from the sidebar footer into Settings; the footer keeps Settings and the
model status. In a conversation the composer shares the left and right edges of
the messages, also while the task status floats at the upper right.

## About

About Perfumer shows the four workflow steps with their own illustrations and
links the Kazunari Matsuda group (Institute of Advanced Energy, Kyoto
University) and the Jiancheng Lv group (College of Computer Science, Sichuan
University). The character artwork and its notice were removed.
