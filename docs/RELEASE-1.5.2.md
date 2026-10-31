# Perfumer 1.5.2

Automatic band requests now pass through one standard-input constructor before
validation and inference. The same route serves new structures, generated
substitutions, and verified relaxed geometries.

The previous fallback used an estimated electron count to select the requested
12 ranks, but omitted it from the model's physical-condition features. On the
reported WSe2 example, replaying that input reproduced the large energy error.
Supplying the complete training input to the same checkpoint produced the
expected training-example spectrum. The repair changes input construction; it
does not shift, clip, sort, or rescale output energies.

Compatible training templates retain priority. Otherwise the application builds
a versioned model target protocol, supplies the selected electron count to the
encoder, and determines crystal-system metadata from the current geometry.
Default protocol choices and estimates remain recorded in result details. They
describe the model request separately from actual QE settings and observations.
Each virtual composition gets its own electron count. Complete explicit model
inputs are preserved, and unsupported physical inputs still fail validation.

Normal conversation responses report the Perfumer-band model result, plot, and
defined numerical metrics directly. Repeated caveat paragraphs and unsolicited
literature comparisons are removed. Detailed conditions, analysis metadata, and
source provenance remain in expandable results and downloadable JSON.

The two scientific checkpoints and frozen model encoder are unchanged. The
114,852-record source index is also unchanged. Existing personal sessions and
results are retained; new predictions use the corrected input constructor.

See the delivery acceptance report for the real-checkpoint comparison, source
regressions, and extracted-installer checks for this build.
