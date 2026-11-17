# Scientific model updates

The bundled default is **Perfumer-band model**, release **3.0.0**. Its checkpoint is 181990056 bytes with SHA256 `3711b9c95a1a26425831d71c55c4fd650be15509dd8e124ece46079addbfba3e`. Model release versions are independent of desktop application versions and appear separately from the model name. Internal checkpoint keys and network identifiers are not renamed.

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
  "version": "3.1.0",
  "compatibility": "perfumer-band-hermitian-fixed-rank-v3",
  "assets": [
    {"key":"band_checkpoint","size":181990056,"sha256":"<actual new checkpoint SHA256>","url":"https://publisher.example/releases/3.1.0/band.pt"}
  ]
}
```

Signing with Node.js uses `crypto.sign(null, payloadBytes, publisherPrivateKey)`; publish `{payload: payloadBytes.toString('base64'), signature: signatureBytes.toString('base64')}`. Never reuse a release version for different bytes. Numeric three-part versions newer than the bundled `3.0.0`, such as `3.1.0`, are supported; prerelease tags are not. The application displays the name **Perfumer-band model** and the release version **3.1.0** separately.

## Compatibility and installation

There is exactly one asset role, `band_checkpoint`, installed as `Perfumer-band-model.pt`. Manifests cannot supply destination paths, scripts, commands, extra assets, or install hooks. No release archive is extracted. Each asset has a positive exact byte count, a lowercase SHA256, and an HTTPS URL; a single asset cannot exceed 1 GiB.

The release-3 checkpoint uses `PeriodicNQSBandModel` with a periodic `hermitian_joint` head, width 640, eight message layers, cutoff 5 Å, 92 global features and 115 node features, the real time-reversal gauge, two Hermitian buffer bands, a learned residual gate and a reference-offset head. Its compatibility string is `perfumer-band-hermitian-fixed-rank-v3`; checkpoints of the 2.0.0 architecture (`…-v2`) do not load in this application. The weight branch is `model_state`; the task is `fixed_global_rank_6plus6_v1`. Band inference no longer depends on a MACE descriptor model or a separate MACE normalization NPZ.

The application pins the feature schema SHA256 `055b8872b04fbfccb43801919486324e7f530f35592556de5ca40c17d1876b77` and the training source fingerprints in `band_package/v2/SOURCE-MANIFEST.json`. The checkpoint must identify the same schema and source snapshots. Loading uses PyTorch `weights_only=True` with a narrow allowlist for the NumPy RNG records of a complete training checkpoint, strict state-dictionary matching and finite model tensors. A release can ship the complete training checkpoint or its inference form written by `scripts/export-band-checkpoint.py`, which is a third of the size; optimizer/RNG state is never used; model-supplied Python modules are not executed. Changes to the architecture implementation or feature protocol require a compatible application release; changing the manifest compatibility string cannot bypass these checks.

The model still receives 12 explicit consecutive, positive, one-based global energy ranks per supported scalar/collinear channel and an explicit shared-VBM-zero or Fermi-zero reference. Application 1.5.1 resolves omitted user-facing values before encoding: explicit model choices take priority, and compatible internal metadata from the newer 114,852-record fixed-index source supplies a training basis. After relaxation, inheriting that basis requires verified original-to-final geometry lineage. The final geometry is QE-verified, while model electron counts, ranks and reference remain separate from actual QE UPF counts and conditions. Their electron-count difference is not an exact rank mapping. Audited fixed-rank requests remain distinct from legacy native-column estimates; formula consensus supplies only a reference prior. Missing or ambiguous training-basis evidence falls back to recorded assumed MP-style PAW counts, filling/elemental-metal priors and bounded model refinement. These estimates do not set unknown physical conditions as known. This application policy does not change the checkpoint, source fingerprints or model-update compatibility. Selected ranks stay fixed across the k path. Selection evidence does not independently establish occupations, a physical band gap or metallicity. The learned Hermitian matrix is a latent representation; its eigenvalues do not supply Kohn–Sham wavefunctions, orbital identities or Berry quantities. See [MODELS.md](../MODELS.md) for provenance and inference limits.

The profile stores downloads under `data/model-updates/pending`, verified releases under `data/model-updates/versions/<version>`, and the restart selection in `data/model-updates/selection.json`. Partial downloads can resume. Files are size/hash checked, then loaded with the bundled scientific runtime before the directory is atomically installed. Installed release directories are immutable through this interface. A download or validation failure leaves the selection unchanged.

## User workflow

In Files & dependencies, open Model updates, check for updates, download an available signed release, and select the installed version. Download progress reports actual received bytes. Restart Perfumer to activate the selection. The running backend retains its original environment, so changing the selection never interrupts an existing calculation. Newly started scientific workers use the selected paths and checksum contract after restart; provenance records the display name, numeric release version, actual asset hashes, and architecture.

Select the bundled model and restart to roll back. The original bundled checkpoint is never overwritten or deleted. Invalid selections, including releases of the earlier v1 and v2 architectures downloaded by a previous application version, fall back to the bundled model at startup with a visible selection error; corrupted selected assets fail scientific checksum validation rather than being silently accepted. Cancelling a check/download stops its owned work and retains partial data for retry. Publisher configuration and model updates do not change the external LLM service or QE environment.

The optional updater API is `createUpdater({root, dataDir, onProgress})`, with `status()`, `check()`, `download()`, `select(versionOrBundled)`, and `cancel()`. `status()` is a cheap snapshot; the UI uses structured state/error codes for localization. Download and selection are separate actions, and all successful selection changes report whether a restart is required.


## Independent relaxation model updates

The relaxation potential has its own signed update channel, `RELAX-MODEL-UPDATE-SOURCE.json`, independent of the Band channel. No public channel is fabricated or enabled in this candidate. Settings supports importing a publisher-signed local package containing `manifest.json`, `publisher.pem` and `Perfumer-relax-model.model`. Review the publisher fingerprint before trusting a new publisher. Size/SHA256/signature checks and a real finite energy/force probe must pass before a version becomes selectable. Selection takes effect after restart; bundled rollback remains available. Active jobs retain their startup selection.

`desktop/scripts/create-relax-package.mjs` prepares a signed package from authorized weights and a publisher private key. Private keys are never included. Compatibility is `perfumer-relax-potential-v1`. Selecting a new **Perfumer-relax model** changes only `PERFUMER_RELAX_MODEL` and its recorded release. It does not change the independent band checkpoint, feature schema or input encoder. Compatibility probes do not establish physical accuracy.

Perfumer-relax model 独立签名更新、导入、重启选择及回退；Perfumer-band model 的权重、特征 schema 和输入编码器独立管理，不再使用 MACE 能带描述符或归一化文件。公开更新地址尚未配置时，可以导入本地签名更新包。本地发布包需核对发布者指纹；导入会验证签名、文件大小与哈希，并实际加载模型进行有限能量/受力检查。兼容性检查不能替代物理精度验证。
