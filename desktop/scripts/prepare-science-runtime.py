"""Build a relocatable CPython embedded runtime from an existing package directory.

Only Lib/site-packages is copied from the source environment. CPython itself is
downloaded from python.org and checked against its published SPDX SHA256. No
virtual-environment executable, pyvenv.cfg, user settings, or model is copied.
"""
from __future__ import annotations

import argparse
import base64
import datetime
import email.parser
import email.policy
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

VERSION = "3.12.10"
ARCHIVE = f"python-{VERSION}-embed-amd64.zip"
ARCHIVE_URL = f"https://www.python.org/ftp/python/{VERSION}/{ARCHIVE}"
OFFICIAL_SHA256 = "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3"
PTH = "python312.zip\n.\nLib/site-packages\n../../agent/perfumer/python\nimport site\n"
COPYLEFT_SOURCES = ("ase", "matscipy", "python-hostlist", "orjson", "tqdm")
VC_VERSION = "14.51.36247.0"
VC_SHA256 = "843068991daaa1f73ad9f6239bce4d0f6a07a51f18c37ea2a867e9beca71295c"
VC_URL = "https://download.visualstudio.microsoft.com/download/pr/ebdab8e5-1d7b-4d9f-a11b-cbb1720c3b12/843068991DAAA1F73AD9F6239BCE4D0F6A07A51F18C37EA2A867E9BECA71295C/VC_redist.x64.exe"
VC_DLLS = ("concrt140.dll", "msvcp140.dll", "msvcp140_1.dll", "msvcp140_2.dll",
           "msvcp140_atomic_wait.dll", "msvcp140_codecvt_ids.dll", "vcamp140.dll",
           "vccorlib140.dll", "vcomp140.dll", "vcruntime140.dll", "vcruntime140_1.dll",
           "vcruntime140_threads.dll")
VC_LICENSE_URL = "https://visualstudio.microsoft.com/wp-content/uploads/2025/10/Visual-C-V14-License-Redistributable_and_Runtime_ENU.docx"


def log(message):
    print(message, flush=True)


def sha256(file):
    digest = hashlib.sha256()
    with Path(file).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def write_json(file, value):
    Path(file).write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def fetch(url, destination, expected=None):
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.is_file() and (expected is None or sha256(destination) == expected):
        return destination
    if destination.exists():
        raise RuntimeError(f"Existing cached download has the wrong hash: {destination}")
    log(f"Download {url}")
    temporary = destination.with_name(destination.name + ".partial")
    request = urllib.request.Request(url, headers={"User-Agent": "Perfumer-runtime-build/1.0"})
    with urllib.request.urlopen(request, timeout=120) as response, temporary.open("wb") as stream:
        shutil.copyfileobj(response, stream, length=1024 * 1024)
    actual = sha256(temporary)
    if expected and actual != expected:
        raise RuntimeError(f"SHA256 mismatch for {url}: {actual}")
    temporary.replace(destination)
    return destination


def skip_bytecode(directory, names):
    return [name for name in names if name == "__pycache__" or name.endswith((".pyc", ".pyo"))]


def package_inventory(site_packages):
    packages = []
    for info in sorted(site_packages.glob("*.dist-info")):
        metadata_file = info / "METADATA"
        metadata = email.parser.BytesParser(policy=email.policy.default).parsebytes(metadata_file.read_bytes())
        license_paths = []
        for file in info.rglob("*"):
            if file.is_file() and any(term in file.name.lower() for term in ("license", "licence", "copying", "notice", "authors")):
                license_paths.append(str(file.relative_to(site_packages)).replace("\\", "/"))
        packages.append({
            "name": metadata["Name"], "version": metadata["Version"],
            "license_expression": metadata.get("License-Expression"),
            "license_metadata": metadata.get("License"),
            "license_classifiers": [value for value in metadata.get_all("Classifier", []) if value.startswith("License ::")],
            "declared_license_files": metadata.get_all("License-File", []),
            "retained_license_files": license_paths,
            "requires_dist": metadata.get_all("Requires-Dist", []),
            "project_urls": metadata.get_all("Project-URL", []),
            "metadata": str(metadata_file.relative_to(site_packages)).replace("\\", "/"),
        })
    return packages


def include_corresponding_sources(packages, runtime, cache):
    by_name = {package["name"].lower().replace("_", "-"): package for package in packages}
    sources = []
    destination = runtime / "third-party-source"
    destination.mkdir(exist_ok=True)
    for name in COPYLEFT_SOURCES:
        package = by_name[name]
        url = f"https://pypi.org/pypi/{name}/{package['version']}/json"
        metadata_file = fetch(url, cache / f"{name}-{package['version']}-pypi.json")
        metadata = json.loads(metadata_file.read_text(encoding="utf-8"))
        source = next(item for item in metadata["urls"] if item["packagetype"] == "sdist")
        downloaded = fetch(source["url"], cache / source["filename"], source["digests"]["sha256"])
        shutil.copy2(downloaded, destination / downloaded.name)
        shutil.copy2(metadata_file, destination / metadata_file.name)
        sources.append({"package": name, "version": package["version"], "url": source["url"],
                        "pypi_metadata_url": url, "sha256": sha256(downloaded),
                        "file": "third-party-source/" + downloaded.name})
    write_json(destination / "SOURCE-MANIFEST.json", sources)
    return sources


def microsoft_signatures(files):
    """Verify Authenticode using Windows trust before copying downloaded code."""
    literals = ",".join("'" + str(file).replace("'", "''") + "'" for file in files)
    script = "$ErrorActionPreference='Stop'; @(" + literals + ") | ForEach-Object { " + r'''
        $signature=Get-AuthenticodeSignature -LiteralPath $_;
        $version=(Get-Item -LiteralPath $_).VersionInfo;
        [PSCustomObject]@{path=$_;status=$signature.Status.ToString();
          signer=$signature.SignerCertificate.Subject;thumbprint=$signature.SignerCertificate.Thumbprint;
          version=$version.FileVersion;original_filename=$version.OriginalFilename}
        } | ConvertTo-Json -Depth 4 -Compress
    '''
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    shell_env = {key: value for key, value in os.environ.items() if key.upper() != "PSMODULEPATH"}
    process = subprocess.run([str(Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"),
                              "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
                             capture_output=True, text=True, encoding="utf-8", timeout=90, env=shell_env)
    if process.returncode:
        raise RuntimeError(process.stderr)
    records = json.loads(process.stdout)
    if isinstance(records, dict):
        records = [records]
    for record in records:
        assert record["status"] == "Valid" and "O=Microsoft Corporation," in record["signer"], record
        assert record["version"] == VC_VERSION, record
    return records


def include_microsoft_runtime(runtime, cache):
    """Extract the signed official CAB payload; never execute its EXE/MSI installer."""
    installer = fetch(VC_URL, cache / "vc_redist.x64.exe", VC_SHA256)
    installer_signature = microsoft_signatures([installer])[0]
    extracted = cache / ("vc-runtime-" + VC_VERSION)
    extracted.mkdir(exist_ok=True)
    data = installer.read_bytes()
    containers = []
    offset = 0
    expand = Path(os.environ["SystemRoot"]) / "System32/expand.exe"
    # The package SHA256 pins the input; validate each CAB header before expansion.
    while (offset := data.find(b"MSCF", offset)) >= 0:
        size = struct.unpack_from("<I", data, offset + 8)[0]
        if (data[offset+4:offset+8] == bytes(4) and data[offset+24:offset+26] == b"\x03\x01"
                and 36 < size <= len(data)-offset):
            cabinet = extracted / f"container-{offset}.cab"
            cabinet.write_bytes(data[offset:offset+size])
            destination = extracted / cabinet.stem
            destination.mkdir(exist_ok=True)
            subprocess.run([str(expand), "-F:*", str(cabinet), str(destination)],
                           check=True, capture_output=True, timeout=60)
            containers.append(destination)
        offset += 4
    assert len(containers) == 2, "Unexpected signed redistributable layout"
    manifest_file = containers[0] / "0"
    manifest = ET.fromstring(manifest_file.read_bytes())
    ns = "{http://schemas.microsoft.com/wix/2008/Burn}"
    payload = next(item for item in manifest.findall(ns + "Payload")
                   if item.attrib["FilePath"] == r"packages\vcRuntimeMinimum_amd64\cab1.cab")
    minimum_cab = containers[1] / payload.attrib["SourcePath"]
    assert hashlib.sha1(minimum_cab.read_bytes()).hexdigest().upper() == payload.attrib["Hash"]
    crt = extracted / "crt-x64"
    crt.mkdir(exist_ok=True)
    subprocess.run([str(expand), "-F:*", str(minimum_cab), str(crt)],
                   check=True, capture_output=True, timeout=60)
    candidates = [crt / (name + "_amd64") for name in VC_DLLS]
    signatures = microsoft_signatures(candidates)
    for file, record, name in zip(candidates, signatures, VC_DLLS):
        raw = file.read_bytes()
        pe_offset = struct.unpack_from("<I", raw, 0x3c)[0]
        assert raw[pe_offset:pe_offset+4] == b"PE\0\0"
        assert struct.unpack_from("<H", raw, pe_offset+4)[0] == 0x8664, "Expected AMD64 DLL"
        assert record["original_filename"].lower() == name
    notices = runtime / "licenses/microsoft-vc-runtime"
    notices.mkdir(parents=True, exist_ok=True)
    document = fetch(VC_LICENSE_URL, cache / "Visual-C-V14-License-Redistributable_and_Runtime_ENU.docx")
    shutil.copy2(document, notices / document.name)
    with zipfile.ZipFile(document) as zipped:
        root = ET.fromstring(zipped.read("word/document.xml"))
    license_text = "\n".join("".join(node.itertext()) for node in root.iter(
        "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}p"))
    (notices / "LICENSE.txt").write_text(license_text + "\n", encoding="utf-8")
    documentation = [
        ("redistributing-visual-cpp-files.html", "https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files"),
        ("visual-studio-2022-redistribution.html", "https://learn.microsoft.com/en-us/visualstudio/releases/2022/redistribution"),
        ("latest-supported-vc-redist.html", "https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist")]
    for filename, url in documentation:
        shutil.copy2(fetch(url, cache / filename), notices / filename)
    shutil.copy2(manifest_file, notices / "SIGNED-INSTALLER-PAYLOAD-MANIFEST.xml")
    entries = []
    for file, signature, name in zip(candidates, signatures, VC_DLLS):
        shutil.copy2(file, runtime / name)
        entries.append({"path": name, "sha256": sha256(file), "bytes": file.stat().st_size,
                        "signature": {key: value for key, value in signature.items() if key != "path"}})
    record = {"version": VC_VERSION, "architecture": "x64", "source_url": VC_URL,
              "official_latest_url": "https://aka.ms/vc14/vc_redist.x64.exe",
              "installer_sha256": VC_SHA256,
              "installer_signature": {key: value for key, value in installer_signature.items() if key != "path"},
              "extraction": "Signed installer CABs expanded with Windows expand.exe; EXE/MSI never executed.",
              "deployment": "App-local x64 minimum runtime family beside python.exe; no global runtime changes.",
              "files": entries, "license_url": VC_LICENSE_URL,
              "license_file": "licenses/microsoft-vc-runtime/LICENSE.txt",
              "license_document_sha256": sha256(document),
              "redistribution_note": "Microsoft limits redistribution to appropriately licensed Visual Studio users under its terms. The runtime EULA alone does not grant public redistribution; confirm applicable license coverage before external distribution.",
              "servicing_note": "App-local DLLs must be updated and redistributed by the application maintainer; Windows Update does not service this private copy.",
              "cpython_overrides": ["vcruntime140.dll", "vcruntime140_1.dll"]}
    write_json(runtime / "licenses/MICROSOFT-VC-RUNTIME.json", record)
    log("Verified Microsoft signatures and bundled matching x64 app-local runtime family")
    return record


def clean_environment(scratch):
    scratch.mkdir(parents=True, exist_ok=True)
    user_profile = scratch / "isolated-user"
    user_profile.mkdir(exist_ok=True)
    system_root = os.environ.get("SystemRoot", r"C:\Windows")
    # Deliberately omit user PATH, PYTHONHOME, PYTHONPATH and the source venv.
    return {"SystemRoot": system_root, "WINDIR": system_root,
            "PATH": str(Path(system_root) / "System32"), "TEMP": str(scratch), "TMP": str(scratch),
            "USERPROFILE": str(user_profile),
            "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8", "PYTHONDONTWRITEBYTECODE": "1",
            "MPLCONFIGDIR": str(scratch / "matplotlib"), "TORCH_HOME": str(scratch / "torch"),
            "PERFUMER_MATERIAL_LIBRARY_DIR": str(scratch / "absent-material-library")}


def run(command, cwd, env):
    result = subprocess.run([str(item) for item in command], cwd=cwd, env=env,
                            capture_output=True, text=True, encoding="utf-8", errors="replace",
                            timeout=180, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    if result.returncode:
        raise RuntimeError(f"Command failed ({result.returncode}): {command}\n{result.stdout}\n{result.stderr}")
    return {"stdout": result.stdout, "stderr": result.stderr, "returncode": result.returncode}


def validate_runtime(runtime, scratch, app_root=None):
    env = clean_environment(scratch)
    probe = r'''
import importlib, importlib.metadata as metadata, json, pathlib, platform, sys
runtime = pathlib.Path(sys.executable).resolve().parent
assert sys.version_info[:3] == (3, 12, 10), sys.version
assert platform.machine().upper() in ('AMD64', 'X86_64'), platform.machine()
assert pathlib.Path(sys.prefix).resolve() == runtime, (sys.prefix, runtime)
assert sys.prefix == sys.base_prefix, (sys.prefix, sys.base_prefix)
assert sys.flags.isolated == 1
assert not (runtime / 'pyvenv.cfg').exists()
names = ['numpy', 'scipy', 'ase', 'spglib', 'h5py', 'torch', 'mace', 'e3nn']
modules = {}
for name in names:
    module = importlib.import_module(name)
    location = pathlib.Path(module.__file__).resolve()
    assert location.is_relative_to(runtime), (name, location)
    modules[name] = str(location)
from mace.calculators import MACECalculator
import numpy as np, torch, h5py
array = np.array([1.0, 2.0], dtype=np.float64)
assert torch.from_numpy(array).numpy().tolist() == [1.0, 2.0]
import tempfile
with tempfile.TemporaryDirectory() as temp:
    with h5py.File(pathlib.Path(temp) / 'test.h5', 'w') as file:
        file['array'] = array
versions = {name: metadata.version(name) for name in ['numpy','scipy','ase','spglib','h5py','torch','mace-torch','e3nn']}
import ctypes
kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
kernel32.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]
kernel32.GetModuleHandleW.restype = ctypes.c_void_p
kernel32.GetModuleFileNameW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_uint]
kernel32.GetModuleFileNameW.restype = ctypes.c_uint
native_modules = {}
for name in ('msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'):
    handle = kernel32.GetModuleHandleW(name)
    assert handle, (name, ctypes.get_last_error())
    buffer = ctypes.create_unicode_buffer(32768)
    assert kernel32.GetModuleFileNameW(handle, buffer, len(buffer))
    location = pathlib.Path(buffer.value).resolve()
    assert location == runtime / name, (name, location, runtime)
    native_modules[name] = str(location)
print('PERFUMER_RUNTIME_JSON=' + json.dumps({'python':platform.python_version(), 'machine':platform.machine(),
    'executable':sys.executable, 'prefix':sys.prefix, 'base_prefix':sys.base_prefix,
    'isolated':sys.flags.isolated, 'sys_path':sys.path, 'versions':versions, 'module_paths':modules,
    'loaded_native_modules':native_modules}))
'''
    result = run([runtime / "python.exe", "-B", "-X", "utf8", "-c", probe], scratch, env)
    line = next(line for line in result["stdout"].splitlines() if line.startswith("PERFUMER_RUNTIME_JSON="))
    imports = json.loads(line.split("=", 1)[1])
    checked = run([runtime / "python.exe", "-B", "-X", "utf8", "-m", "pip", "--isolated", "check"], scratch, env)
    assert "No broken requirements found" in checked["stdout"]
    evidence = {"imports": imports, "import_stderr": result["stderr"], "pip_check": checked}
    if app_root:
        workspace = scratch / "Structure Workspace With Spaces"
        workspace.mkdir()
        job_file, result_file = workspace / "job.json", workspace / "result.json"
        write_json(job_file, {"tool": "inspect_structure", "session": "embedded-runtime-check",
                             "workspace": str(workspace), "params": {"structure_spec": "Si"},
                             "resultPath": str(result_file), "cancelPath": str(workspace / "cancel")})
        worker = app_root / "agent" / "perfumer" / "python" / "worker.py"
        worker_run = run([runtime / "python.exe", "-B", "-X", "utf8", worker, job_file], scratch, env)
        inspected = json.loads(result_file.read_text(encoding="utf-8"))
        assert inspected["n_atoms"] == 2 and inspected["formula"] == "Si2", inspected
        evidence["structure_inspection"] = {"worker_sha256": sha256(worker), "result": inspected, "process": worker_run}
    return evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-site-packages", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--project-root", required=True, type=Path)
    parser.add_argument("--relocated-app", type=Path)
    parser.add_argument("--resume", action="store_true", help="Resume validation of this script's completed package copy.")
    parser.add_argument("--refresh-sources", action="store_true", help="Append source archives and refresh inventories of a verified runtime without recopying or deleting packages.")
    parser.add_argument("--refresh-native", action="store_true", help="Add/update signed app-local Microsoft runtime and recheck loaded paths without recopying packages.")
    args = parser.parse_args()
    refresh = args.refresh_sources or args.refresh_native
    source, output, project = (value.resolve() for value in (args.source_site_packages, args.output, args.project_root))
    relocated_app = (args.relocated_app or output.parent / "Relocated App With Spaces").resolve()
    relocated = relocated_app / "runtime" / "python"
    if not source.is_dir() or not (source / "torch").is_dir():
        raise RuntimeError("Source must be the verified scientific Lib/site-packages directory.")
    for destination in (output, relocated_app):
        if destination.exists() and not ((args.resume or refresh) and destination.is_dir()
                                          and (destination == output or refresh)):
            raise RuntimeError(f"Build destination must not already exist: {destination}")
        if destination.is_relative_to(project) or destination.is_relative_to(source) or source.is_relative_to(destination):
            raise RuntimeError(f"Build outputs must stay outside source/project trees: {destination}")
    if output.is_relative_to(relocated_app) or relocated_app.is_relative_to(output):
        raise RuntimeError("Runtime output and relocation test must be separate directories.")
    cache = output.parent / "downloads"
    verification_file = output.parent / "science-runtime-verification.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    packages = package_inventory(source)
    archive = fetch(ARCHIVE_URL, cache / ARCHIVE, OFFICIAL_SHA256)
    spdx_file = fetch(ARCHIVE_URL + ".spdx.json", cache / (ARCHIVE + ".spdx.json"))
    spdx = json.loads(spdx_file.read_text(encoding="utf-8"))
    cpython = next(item for item in spdx["packages"] if item.get("name") == "CPython")
    published_sha = next(item["checksumValue"] for item in cpython["checksums"] if item["algorithm"] == "SHA256")
    assert published_sha == OFFICIAL_SHA256 == sha256(archive)
    sigstore = fetch(ARCHIVE_URL + ".sigstore", cache / (ARCHIVE + ".sigstore"))
    log("Verified official CPython embedded archive SHA256")
    destination_packages = output / "Lib" / "site-packages"
    licenses = output / "licenses"
    if args.resume or refresh:
        assert (output / "python312._pth").read_text(encoding="ascii") == PTH
        assert (licenses / "PACKAGE-LICENSE-INVENTORY.json").is_file()
        assert (output / "third-party-source" / "SOURCE-MANIFEST.json").is_file()
        native_manifest = output / "licenses/MICROSOFT-VC-RUNTIME.json"
        overrides = {}
        if native_manifest.is_file():
            previous_native = json.loads(native_manifest.read_text(encoding="utf-8"))
            assert previous_native["installer_sha256"] == VC_SHA256
            overrides = {item["path"]: item["sha256"] for item in previous_native["files"]
                         if item["path"] in previous_native["cpython_overrides"]}
        with zipfile.ZipFile(archive) as zipped:
            for member in zipped.infolist():
                if not member.is_dir() and member.filename != "python312._pth":
                    expected = overrides.get(member.filename, hashlib.sha256(zipped.read(member)).hexdigest())
                    assert sha256(output / member.filename) == expected, member.filename
        sources = json.loads((output / "third-party-source" / "SOURCE-MANIFEST.json").read_text(encoding="utf-8"))
        for item in sources:
            assert sha256(output / item["file"]) == item["sha256"]
        log("Resuming validation; official interpreter and source archive hashes verified")
        if args.refresh_sources:
            assert (output / "runtime.json").is_file(), "Source refresh requires a previously verified runtime."
            sources = include_corresponding_sources(packages, output, cache)
    else:
        output.mkdir()
        with zipfile.ZipFile(archive) as zipped:
            for member in zipped.infolist():
                if not (output / member.filename).resolve().is_relative_to(output):
                    raise RuntimeError("Archive contains an unsafe path.")
            zipped.extractall(output)
        (output / "python312._pth").write_text(PTH, encoding="ascii")
        log("Copying verified scientific packages, retaining metadata, licenses and package tests")
        shutil.copytree(source, destination_packages, ignore=skip_bytecode)
        licenses.mkdir()
        shutil.copy2(spdx_file, licenses / spdx_file.name)
        shutil.copy2(sigstore, licenses / sigstore.name)
        sources = include_corresponding_sources(packages, output, cache)
    native_runtime = include_microsoft_runtime(output, cache)
    assert not (output / "pyvenv.cfg").exists()
    for pth in destination_packages.glob("*.pth"):
        for line in pth.read_text(encoding="utf-8").splitlines():
            if line.strip() and not line.startswith(("#", "import ", "import\t")) and Path(line).is_absolute():
                raise RuntimeError(f"Package .pth has a nonrelocatable absolute path: {pth}: {line}")
    if list(destination_packages.glob("*.egg-link")):
        raise RuntimeError("Editable package links are not allowed in a relocatable build.")
    write_json(licenses / "PACKAGE-LICENSE-INVENTORY.json", {"packages": packages, "source_archives": sources,
        "notes": ["All package directories and dist-info metadata/license files are copied unchanged except bytecode caches.",
                  "CPython LICENSE.txt and published SPDX document are retained.",
                  "python-hostlist metadata declares GPL2+; ASE and matscipy include LGPL licenses; orjson and tqdm include MPL-2.0 components.",
                  "Corresponding upstream source archives for these five packages are shipped with verified PyPI digests.",
                  "Matplotlib's retained FreeType notice offers FTL OR GPL-2.0-or-later; preserve the FreeType acknowledgement when using the FTL option.",
                  "SciPy's bundled GCC runtime notice is GPL-3.0-or-later WITH GCC-exception-3.1; its full license and exception text are retained.",
                  "Keep libraries and notices user-accessible and replaceable; this inventory is not a conclusion about application-license compatibility.",
                  "Other packages and bundled native dependencies have their own notices in package license files."]})
    existing_metadata = None
    if refresh:
        existing_metadata = json.loads((output / "runtime.json").read_text(encoding="utf-8"))
        assert all(existing_metadata["validation"][key] for key in ("isolated_imports", "relocated_imports", "pip_check", "direct_worker_structure_inspection"))
        original = {"imports": {"versions": existing_metadata["versions"]}}
        original = validate_runtime(output, output.parent / "verification-work" / "native-refresh")
        write_json(output.parent / "science-native-runtime-verification.json", original)
        log("Refresh imports, app-local loaded DLL paths and pip check passed")
    else:
        log("Checking imports in the original embedded runtime using a minimal system-only PATH")
        original = validate_runtime(output, output.parent / "verification-work" / "original")
        log("Copying runtime into a relocated app layout with spaces")
        shutil.copytree(output, relocated, ignore=skip_bytecode)
        relocated_source = relocated_app / "agent" / "perfumer"
        shutil.copytree(project / "agent" / "perfumer" / "python", relocated_source / "python", ignore=skip_bytecode)
        shutil.copytree(project / "agent" / "perfumer" / "examples", relocated_source / "examples", ignore=skip_bytecode)
        moved = validate_runtime(relocated, output.parent / "verification-work" / "relocated", relocated_app)
        assert original["imports"]["versions"] == moved["imports"]["versions"]
        log("Relocated imports, NumPy/PyTorch interop, HDF5, pip check and direct worker structure inspection passed")
        write_json(verification_file, {"original": original, "relocated": moved, "relocated_app": str(relocated_app),
                                      "model_inference_run": False, "qe_run": False})
    log("Hashing runtime payload")
    files = [{"path": file.relative_to(output).as_posix(), "bytes": file.stat().st_size, "sha256": sha256(file)}
             for file in sorted(output.rglob("*")) if file.is_file() and file not in (output / "FILES-SHA256.json", output / "runtime.json")]
    file_manifest = output / "FILES-SHA256.json"
    write_json(file_manifest, files)
    metadata = {"format_version": 1, "runtime": "CPython Windows x64 embeddable", "python": VERSION,
                "created_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "archive_url": ARCHIVE_URL, "archive_sha256": sha256(archive),
                "official_hash_source": ARCHIVE_URL + ".spdx.json",
                "sigstore_note": "Official bundle retained; verification here compares the published SPDX SHA256, not Sigstore signatures.",
                "pth_relative_entries": PTH.splitlines(), "versions": original["imports"]["versions"],
                "package_count": len(packages), "payload_file_count": len(files),
                "payload_bytes": sum(item["bytes"] for item in files),
                "manifest_sha256": sha256(file_manifest), "manifest_scope": "All payload files before FILES-SHA256.json and runtime.json are added.",
                "excluded": ["__pycache__ directories", "*.pyc", "*.pyo"],
                "package_test_directories_removed": False, "source_archives": sources,
                "microsoft_runtime": {"version": native_runtime["version"], "installer_sha256": VC_SHA256,
                                      "manifest": "licenses/MICROSOFT-VC-RUNTIME.json"},
                "validation": {"isolated_imports": True, "relocated_imports": True, "pip_check": True,
                               "direct_worker_structure_inspection": True, "models_or_qe_executed": False},
                "runtime_requirements": ["Windows x64 compatible with CPython 3.12 and bundled native wheels",
                                         "Ship at perfumer/runtime/python with app worker sources at perfumer/agent/perfumer/python"],
                "license_inventory": "licenses/PACKAGE-LICENSE-INVENTORY.json"}
    if existing_metadata:
        metadata["created_utc"] = existing_metadata["created_utc"]
        metadata["native_refreshed_utc" if args.refresh_native else "sources_refreshed_utc"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    if "loaded_native_modules" in original["imports"]:
        metadata["validation"]["app_local_msvc_loaded"] = True
    write_json(output / "runtime.json", metadata)
    log(json.dumps({"runtime": str(output), "payload_bytes": metadata["payload_bytes"],
                    "versions": metadata["versions"], "manifest_sha256": metadata["manifest_sha256"],
                    "verification": str(verification_file)}, indent=2))


if __name__ == "__main__":
    main()
