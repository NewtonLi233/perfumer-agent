# Scientific model updates

The bundled default is **Perfumer-band model v1.0**. Its checkpoint SHA256 remains `46547ea61b910038a5d11e87d60b7695c495542a29b796dc4d4131070afd7101`. Model release versions are independent of desktop application versions. Internal checkpoint keys and network identifiers are not renamed.

No public update service is configured in this release. The application therefore disables checking for updates and continues using its bundled model. The developer integration test uses a locally signed fixture; it is not a published scientific model release.

## Publisher configuration

An authorized publisher can place `MODEL-UPDATE-SOURCE.json` in the repository root before staging. The build validates it and copies only its canonical public configuration to `desktop/stage/MODEL-UPDATE-SOURCE.json`; after installation the file is `resources/perfumer/MODEL-UPDATE-SOURCE.json`.

The object must contain exactly these two fields:

```json
{
  "manifestURL": "https://publisher.example/releases/latest.json",
  "publicKey": "-----BEGIN PUBLIC KEY-----\n<Ed25519 public SPKI base64>\n-----END PUBLIC KEY-----\n"
}
```

The example URL and key are placeholders, not a working service. HTTPS is required; URLs with credentials, fragments, localhost, or literal IP hosts are rejected. Only an Ed25519 **public SPKI PEM** is accepted. Private PEMs and extra configuration fields are rejected. Keep the signing private key outside the repository, build inputs, application, and user profile. The bundled public key is the trust anchor: a remotely supplied key cannot replace it.

## Signed manifest

The HTTPS response is a JSON envelope with exactly `payload` and `signature` string fields. `payload` is standard padded base64 of the exact UTF-8 JSON bytes below. `signature` is standard base64 of the 64-byte Ed25519 signature over those **decoded payload bytes**, not over the envelope or a reserialized object. Whitespace or newline changes to the payload require a new signature. The whole response is limited to 64 KiB.

Example decoded payload; replace all placeholders with actual released assets:

```json
{
  "schema": 1,
  "model": "perfumer-band",
  "version": "1.1.0",
  "compatibility": "perfumer-band-split-point-v1",
  "assets": [
    {"key":"band_checkpoint","size":472277751,"sha256":"<actual new checkpoint SHA256>","url":"https://publisher.example/releases/1.1.0/band.pt"},
    {"key":"mace_model","size":44431951,"sha256":"b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95","url":"https://publisher.example/releases/1.1.0/features.model"},
    {"key":"mace_norm","size":2360,"sha256":"fcbf2e1d88b33929c48382627a420905b2bf57ee0fa084b0bd473769539a66fc","url":"https://publisher.example/releases/1.1.0/normalization.npz"}
  ]
}
```

Signing with Node.js uses `crypto.sign(null, payloadBytes, publisherPrivateKey)`; publish `{payload: payloadBytes.toString('base64'), signature: signatureBytes.toString('base64')}`. Never reuse a release version for different bytes. Numeric three-part versions such as `1.1.0` are supported; prerelease tags are not. The application displays this example as **Perfumer-band model v1.1**.

## Compatibility and installation

There are exactly three asset roles with fixed local filenames. Manifests cannot supply destination paths, scripts, commands, extra assets, or install hooks. No release archive is extracted. Each asset has a positive exact byte count, a lowercase SHA256, and an HTTPS URL; a single asset cannot exceed 1 GiB.

This application supports the existing `split_point` architecture: width 1024, eight layers, cutoff 6 Å, 256 MACE features, symmetry enabled, no material-ID lookup weights, and the `model` weight branch. Loading uses PyTorch `weights_only=True`, strict state-dictionary matching, finite model weights, and finite energy normalization with positive sigma. It does not execute model-supplied Python modules. The feature MACE model and normalization must match the exact hashes and sizes shown above. Changes to those assets or the feature protocol require a compatible application release; merely changing the compatibility string cannot bypass validation.

The profile stores downloads under `data/model-updates/pending`, verified releases under `data/model-updates/versions/<version>`, and the restart selection in `data/model-updates/selection.json`. Partial downloads can resume. Files are size/hash checked, then loaded with the bundled scientific runtime before the directory is atomically installed. Installed release directories are immutable through this interface. A download or validation failure leaves the selection unchanged.

## User workflow

In Dependencies & models, check for updates, download an available signed release, and select the installed version. Download progress reports actual received bytes. Restart Perfumer to activate the selection. The running backend retains its original environment, so changing the selection never interrupts an existing calculation. Newly started scientific workers use the selected paths and checksum contract after restart; provenance records the display name, numeric release version, actual asset hashes, and architecture.

Select the bundled model and restart to roll back. The original bundled checkpoint is never overwritten or deleted. Invalid selections fall back to the bundled selection at startup with a visible selection error; corrupted selected assets fail scientific checksum validation rather than being silently accepted. Cancelling a check/download stops its owned work and retains partial data for retry. Publisher configuration and model updates do not change the external LLM service or QE environment.

The optional updater API is `createUpdater({root, dataDir, onProgress})`, with `status()`, `check()`, `download()`, `select(versionOrBundled)`, and `cancel()`. `status()` is a cheap snapshot; the UI uses structured state/error codes for localization. Download and selection are separate actions, and all successful selection changes report whether a restart is required.


## 1.4.0: independent relaxation model updates

The relaxation potential has its own signed update channel, `RELAX-MODEL-UPDATE-SOURCE.json`, independent of the Band channel. No public channel is fabricated or enabled in this candidate. Settings supports importing a publisher-signed local package containing `manifest.json`, `publisher.pem` and `Perfumer-relax-model.model`. Review the publisher fingerprint before trusting a new publisher. Size/SHA256/signature checks and a real finite energy/force probe must pass before a version becomes selectable. Selection takes effect after restart; bundled rollback remains available. Active jobs retain their startup selection.

`desktop/scripts/create-relax-package.mjs` prepares a signed package from authorized weights and a publisher private key. Private keys are never included. Compatibility is `perfumer-relax-potential-v1`. Selecting a new relaxation model changes only `PERFUMER_RELAX_MODEL` and its recorded release; the Band feature model and normalization remain pinned. Compatibility probes do not establish physical accuracy.

弛豫模型现在独立签名更新、导入、重启选择及回退；能带特征权重保持固定。公开更新地址尚未配置时，可以导入本地签名更新包。本地发布包需核对发布者指纹；导入会验证签名、文件大小与哈希，并实际加载模型进行有限能量/受力检查。兼容性检查不能替代物理精度验证。
