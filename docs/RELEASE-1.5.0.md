# Perfumer 1.5.0

Perfumer-band model now uses model release 2.0.0. Its checkpoint-matched periodic
Hermitian architecture replaces the former MACE-descriptor band pipeline. The
input contract requires fixed one-based energy ranks (12 consecutive ranks per
spin channel), an explicit energy reference and compatible physical conditions,
or a complete validated v2 input. Missing ranks are reported rather than inferred
from a formula, electron-count guess or old moving Fermi window. Scalar and
collinear inputs are supported; unsupported SOC inputs are rejected.

Results preserve raw values, requested ranks, geometry, reference and checkpoint
provenance. A requested-group separation is not proof of a physical band gap or
metallic state. Model names are consistently **Perfumer-band model** and
**Perfumer-relax model**; release versions remain separately visible. The relax
model remains version 1.0.0 with unchanged weights.

**书生 / Shanghai AI Lab** is available in LLM connection settings with Sage-A1.5
and the official OpenAI-compatible API endpoint. Streaming text, reasoning fields,
tool calls and usage are handled through the existing provider transport. The
official 256K context capacity is a fallback for this exact endpoint/model;
advertised deployment limits take precedence. Enter your own API key, test, then
save. No account key, test chat page or promotional free-access promise is bundled.

New tasks allow **256 model requests and 800,000,000 cumulative budget tokens**.
These tokens count input, output and cache usage; they are separate from the
single-request context capacity and are not a provider billing balance. Existing
task ledgers retain their history and original allowance. Explicit continuation
adds another 256 requests / 800M tokens without clearing accumulated counters.

Usage and task status float on the right and hide while Results is open. The
continuation button uses black and white. First-time setup uses muted colors,
and the workspace introduction appears only in the Models category instead of
repeating across every settings category.

First-time WSL setup now launches fixed installation commands in a hidden real
console instead of redirecting stdin, which prevented the inbox WSL bootstrap
from starting on some Windows systems. Durable receipts retain installation,
completion and restart status after reopening Perfumer. UAC approval and a
Windows restart can still be required; Perfumer does not restart Windows itself.

The package contains no personal configuration, conversations or scientific
corpus. The installer and bundled file inventory identify the source commit and
scientific hashes. Existing user profiles and historical results remain intact.
See the accompanying validation report for checks against the delivered build.
