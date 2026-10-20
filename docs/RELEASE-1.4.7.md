# Perfumer 1.4.7

## Windows setup

Getting started displays the current step, saved configuration, and next action.
The scientific models are included and require no activation key. A local model
service or API connection is needed for AI tasks. WSL 2 and Quantum ESPRESSO are
needed for QE calculations and can be installed later. Materials Project remains
in ordinary Settings.

The WSL action requests Windows administrator permission explicitly. Settings
shows checking, permission, Windows installation, restart, private distribution,
QE installation, and verification separately. A percentage is displayed only
when Windows reports one or verified downloads provide byte counts; other stages
use an indeterminate progress bar.

Windows setup can outlive Perfumer. A durable operation receipt prevents starting
a duplicate installer after reopening the app. Reboot-required status remains
until the Windows boot changes. After a restart, reopen Settings, check WSL, and
continue QE setup. A detected WSL installation without a distribution is valid:
Perfumer imports and verifies its own WSL 2 environment under the original user.
QE is marked ready only after its verification succeeds.

The implementation follows Microsoft's [WSL installation guide](https://learn.microsoft.com/en-us/windows/wsl/install)
and [command reference](https://learn.microsoft.com/en-us/windows/wsl/basic-commands).
System setup uses `wsl --install --no-distribution --web-download`, or the kernel
update path when applicable. It never requests an automatic Windows restart.

## Task limits

Each new AI task allows **64 model requests and 2,000,000 cumulative budget
tokens**. A model request is one provider request, including a retry. A run is an
execution attempt; an interrupted or retried task retains its cumulative ledger.
A tool call and a streamed text delta are not model requests. A parallel set of
tools can complete within one model response.

The context capacity controls how much one request can contain. It is separate
from the cumulative task allowance. Budget tokens include input, output, cached
read, and cached write tokens. They are not a currency amount; provider prices
and cache rates differ.

Before dispatch, the application saves a request count and a conservative input
estimate plus the full output allowance. A request that cannot fit is not sent.
Successful, complete provider usage reconciles that reservation. Missing usage,
partial errors, and interrupted requests keep a conservative charge. A provider
report can exceed an estimate; subsequent requests are then stopped. This is a
request admission limit, not a provider-side financial cap.

Automatic SDK retries are disabled. Unexpected repeated HTTP dispatches are
separately reserved. Failed, cancelled, interrupted, and restarted runs retain
the same ledger. An explicit continuation must identify the latest stopped run
and grants one additional bounded allowance without clearing lifetime counters.
It can include revised instructions. Merely reopening, reconnecting, or sending
an ordinary message does not grant more budget.

At the limit, results and history remain available. The task shows **Budget
reached · Stopped**. Use the explicit allowance button to continue, or start a new
conversation for another task.

The defaults allow a substantial multi-step materials task while bounding
unexpected loops. The motivating case made 1,563 model requests and 1,565 tool
calls in its long run; 1,549 reads targeted one QE log, mostly one line at a time.
Twelve consecutive tiny reads of the same large file now stop that pattern with
guidance to read relevant sections in useful batches. File content and scientific
results are not rewritten.

## Retained behavior

History still compacts adjacent saved text deltas before rendering. Live streaming,
event sequence deduplication, replacement and tool boundaries, reconnect cursors,
answer visibility, collapsed calculation records, per-pane result selection, and
scientific model weights are preserved.

Validation uses frozen session copies, isolated profiles, local mock providers,
injected Windows process fixtures, and actual Electron rendering. No paid LLM
requests or automatic replay of the user's scientific task are required. An
untouched Windows machine still needs real end-to-end WSL/UAC/reboot acceptance;
fixtures alone do not establish success on every Windows configuration.
