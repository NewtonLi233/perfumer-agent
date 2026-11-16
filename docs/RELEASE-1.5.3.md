# Perfumer 1.5.3

This release changes how Perfumer looks and is operated. Scientific models,
calculations, stored conversations and results are unchanged from 1.5.2.

The window frame follows the macOS convention. Close, minimize and zoom controls
lead the title bar, the application menu sits beside them, and secondary windows
centre their title. In the workspace the toolbar shares the controls' row and
the sidebar runs the full height of the window.

The workspace uses cool neutral surfaces, hairline edges, continuous corners and
frosted dialog backdrops. The start view centres on the mark, one question and
three described examples. While no chat model is configured it shows one prompt
that opens the connection settings. The sidebar gains an entry for Dependencies
and models, and the toolbar offers New chat while the sidebar is hidden.
Shortcuts: Ctrl+N starts a chat, Ctrl+B shows or hides the sidebar, Ctrl+. shows
or hides Results, and `/` focuses the composer.

Results are easier to read. The calculation selector names each entry by its
typeset, reduced formula and its source, then the calculation and its outcome,
for example `GaP · InP_COD9008846 — Band prediction · Completed`. Stored record
identities are unchanged. The crystal view draws the cell as uniform tubes with
labelled a, b and c vectors, repeats atoms that lie on a cell face on the
opposite face, always fits the whole cell, and offers views along each axis; the
cell's lengths, angles, volume and lattice vectors are listed below it. The band
plot is framed, with guides at every high-symmetry point and a dashed 0 eV
reference, and shows its key figures above the curves in the same wording as
the provenance entry. The relaxation view has one card per phase, an optional
logarithmic force axis, and a table of every recorded step. Displayed values
are the recorded ones; only their presentation changed.

Dependencies and models is arranged as a category sidebar beside grouped cards.
Categories and the frame stay in place while content scrolls; previously the
category tabs could slide beneath the title bar. Getting started uses a
three-step segmented control. Settings follows the same arrangement: its
categories sit in a sidebar on the left and the selected category's content on
the right. When the dialog is resized narrower than 640 px, the categories move
above the content.

The installer gains a welcome page and states, on that page and for the whole
installation in the install page header, that building the scientific
environment may take ten minutes or more and that the window should stay open.
The finish page describes the first launch. The installer renders at the
display's resolution with current system fonts and carries Perfumer artwork.
The same timing guidance appears beside the optional Quantum ESPRESSO
environment, and the startup screen notes that the first launch can be slower.

Limits of this build: the installer remains a standard Windows wizard. The
release smoke check's rule against green accents now covers the workspace and
excludes the window's own controls.
