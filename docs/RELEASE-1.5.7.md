# Perfumer 1.5.7

This release fixes two problems found in 1.5.6 on its first day of use. The
scientific models, the calculations and stored conversations are unchanged.

## Run process

- The run process is part of the message column again. In 1.5.6 the "View
  activity" pill and the card under it were placed at the left edge of the
  conversation, so in a wide window without the Results panel they sat well to
  the left of the answers, the divider and the composer. They now share the
  same edges at every window width.
- A step title names the file it works on without the identifier the service
  stores it under. A structure fetched from the web was titled
  `Perfumer-relax model → Quantum ESPRESSO · b886c655-2a3e-4703-ac75-268c55f3d40b-hBN_parent`;
  it now reads `… · hBN_parent`. A Materials Project structure reads `mp-149`.
  As before, the title changes to the formula once the result is known.

## Quantum ESPRESSO start-up errors

When Quantum ESPRESSO cannot start, the step in the conversation gives the
cause and the next step, and keeps the launcher's own output under "Raw
message". `wsl.exe` writes its messages in UTF-16, and that output was read as
UTF-8, so the raw message of a missing WSL distribution was a row of unreadable
characters. The launcher is now started with `WSL_UTF8=1` and its output is
read in the encoding it was written in, also for WSL releases that ignore that
setting. The raw message now reads, for example:

    不存在具有所提供名称的分发。 错误代码： Wsl/Service/WSL_E_DISTRO_NOT_FOUND

`launcher.log` in the relaxation's `qe` folder is saved as UTF-8 text.

## Checks

- `scripts/test-qe-launcher-output.py` covers UTF-16, UTF-8 and mixed launcher
  output, the reported message, the saved log and the progress lines; the
  failure was also reproduced with the real `wsl.exe` in both encodings.
- `desktop/tests/workspace-interface-e2e.cjs` compares the edges of the run
  process, its card, the divider and the answer in a 1700 px window, and checks
  the title of a stored file.
