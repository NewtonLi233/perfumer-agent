# Perfumer 1.5.5

This release makes the assistant's tools harder to misuse and fixes the problems
found in 1.5.4 by its users and by a full audit of the application. The
scientific models and stored conversations are unchanged from 1.5.4.

## Structure files

Uploaded structures are recognised from their content, so the file name and
extension no longer matter. Readable formats: CIF, POSCAR/CONTCAR, extended XYZ
with a lattice, XSF, Quantum ESPRESSO `pw.x` input (`.in`, `.pwi`) and output
(`.out`, `.pwo`), and JSON. Quantum ESPRESSO inputs are read for every `ibrav`
(lattices given by `celldm` or by `A`, `B`, `C` and cosines), where previously
only `ibrav = 0` was read and other inputs made the assistant retry until the
run stopped. Files with a byte-order mark or in UTF-16 are read. JSON may give
Cartesian `xyz`, lower-case element symbols, or the pymatgen layout.

A file that cannot be used is refused with its reason: a CIF with partially
occupied sites (previously read as an ordered crystal of one of the species),
an XYZ without a lattice, atoms on top of each other, a missing JSON field, or
a file that is not in the conversation, in which case the message lists the
files that are. Host paths no longer appear in these messages.

## Heterostructures and supercells

`build_heterostructure` stacks two to four 2D layers, given bottom to top as
monolayers or as layered bulk crystals from which one layer is taken. It puts
the layers on one in-plane lattice and reports each layer's strain (using a
supercell when 1x1 does not match), orients the layers from their structures
rather than from how their files were written, places them in a named stacking
(AB, AA, BA aligned; AA', AB', A'B with one layer rotated by 180 degrees), sets
the interlayer gap so that the closest atoms sit at 0.965 of the sum of their
van der Waals radii (6.44 A between the metal planes of MoSe2/WSe2 in AB), and
adds enough vacuum for the Quantum ESPRESSO 2D relaxation. The result names
which atoms sit above which. A request to stack monolayers is no longer treated
as a request for a single layer.

`make_supercell` repeats a cell; the message for a cell with fewer than twelve
valence electrons names it.

## Band paths

- A slab or 2D layer gets its in-plane path (for example Γ–M–K–Γ) whether or
  not its file marks the vacuum direction as periodic.
- A path written by the user is followed: point names (`Γ-M-K-Γ`, with `|`
  starting a new segment), names with fractional coordinates
  (`Γ(0,0,0)-M(0.5,0,0)-K(1/3,1/3,0)`), or a Quantum ESPRESSO
  `K_POINTS crystal_b` block with its point counts. The plot keeps the user's
  names. Candidate screening accepts the same path.
- Explicit coordinates are used as listed and their high-symmetry points are
  named. A short list made only of high-symmetry points is taken as the
  vertices of a path and sampled along the segments between them; in 1.5.4
  such a list was plotted as a few points joined by straight lines.
- Candidate band plots carry the names and breaks of their path.
- A short segment of the standard path (Γ–A of a hexagonal bulk cell) is no
  longer drawn as a break.

## Predictions without relaxation

Without `use_relaxed` a structure is predicted from a matched library input,
else from its verified relaxed geometry when it has one, else as supplied.
Previously an uploaded structure that was not in the library returned an error
that sent the assistant to run a relaxation the user had not asked for. A path
or sampling chosen by the user predicts the structure itself instead of
returning "differs from the stored input".

When Quantum ESPRESSO is not installed, `relax_structure` says so and the
assistant is told before it plans. A failed start no longer invalidates an
earlier converged relaxation; a start-up failure of `pw.x` is reported as such
with the launcher's output instead of "not converged"; a relaxation that
stopped in Quantum ESPRESSO continues from its last geometry; and the tool's
time limit follows the configured Quantum ESPRESSO limit.

## Assistant and tools

- Tool errors reach the model as the reason the worker gave, without a
  traceback, and the expanded tool row in the conversation shows that reason.
- A tool error that the assistant went on to explain or work around no longer
  marks the whole run as failed. A relaxation that stopped before convergence
  is shown as not converged, not as a failed tool.
- A monolayer request made earlier in a conversation no longer blocks a later
  three-dimensional crystal.
- `convention` and `n_spin` are described as model targets: `fermi` is for
  metals and makes a semiconductor look metallic; `n_spin = 2` is for magnetic
  materials.
- Reading, cutting and stacking structures run beside a long calculation
  instead of queueing behind it; the queue waits up to an hour. Memory
  admission keeps a tenth of the machine for the system (previously 15 % and at
  least 1 GiB) and says how much is needed and how much is free.
- The system prompt lists the readable formats, describes the online tools only
  when they are enabled, and takes the model release from the model identity.
- Chinese error messages name the cause (model service 401, 404, 429,
  connection, missing Quantum ESPRESSO, unreadable structure, memory) and show
  an unknown error as it was reported.
- `inspect_structure` gives the model a short summary; compaction keeps the
  paths of candidates and imported structures; uploaded file names are stored
  in a form the file tools accept; a library structure is returned as a path
  relative to the conversation.

## Results

- Formulas read cation first: GaAs, WSe₂, NaCl. A stack is named by its layers
  and stacking (`MoSe₂/WSe₂ · AB`). Candidates show their formula and number
  (`Ga₂AsP · Candidate 3`). Two calculations of one material show what tells
  them apart (k points, spin, relaxed geometry) in the result list and in the
  download list.
- The band plot is shifted so that the valence band maximum of a gapped result
  sits on the zero line; the saved energies stay as predicted and the details
  give the shift.
- With two spin channels the figures above the plot are marked as describing
  both channels; a magnetic semiconductor whose channels hold different numbers
  of occupied bands now gets its gap.
- The relaxation panel recognises the first phase again (step count, force
  target).
- Settings opens while a candidate's band file is loading or missing, and the
  interface language can be switched in that state.

## Desktop

- Ctrl+, opens Settings; Dependencies & models keeps its menu entry.
- The main window fits the work area of small or scaled displays.
- If the local service stops unexpectedly it is started again once and the
  workspace reloads; a second stop within two minutes closes the application
  with the log location, as before.
- Moving the data folder closes the Settings window as well.
- `SCIENCE-BUNDLE.json` takes the model release numbers from the identity
  modules, and staging refuses mismatched desktop and agent versions.
