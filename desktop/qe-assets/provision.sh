#!/bin/bash
set -euo pipefail
test "$(cat /etc/perfumer-qe-owner)" = "$2"
# Same advisory lock as the application runner: no repair can replace libraries
# under a running user calculation, and queued calculations wait for setup.
exec 9>/tmp/perfumer-qe.lock
if ! flock -n 9; then
  echo 'A QE calculation is running. Wait for it to finish, then Resume setup.' >&2
  exit 73
fi
pidfile="/tmp/perfumer-qe-install-$2.pid"
printf '%s\n' "$$" > "$pidfile"
trap 'rm -f -- "$pidfile"' EXIT
export DEBIAN_FRONTEND=noninteractive
export LC_ALL=C.UTF-8 LANG=C.UTF-8
export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1
# NAT/VPN configurations can leave WSL's shared resolver unavailable. Never edit
# /mnt/wsl/resolv.conf (shared by other distros). Bootstrap only these two official
# apt hosts with freshly Windows-resolved addresses in this owned /etc/hosts.
if ! test -x /usr/bin/python3 || ! test -s /etc/ssl/certs/ca-certificates.crt || test -n "$(dpkg --audit)"; then
if ! timeout 6 getent ahostsv4 archive.ubuntu.com >/dev/null; then
  echo 'PERFUMER_PHASE Using Windows-resolved Ubuntu repository addresses in the private environment'
  sed -i '/ # perfumer-repository$/d' /etc/hosts
  # PERFUMER_WINDOWS_REPOSITORY_ADDRESSES
fi
# Only this imported, ownership-checked distro is changed. Apt verifies Ubuntu's
# signed repository metadata and package hashes; insecure repositories are refused.
printf '%s\n' 'deb http://archive.ubuntu.com/ubuntu noble main universe' 'deb http://archive.ubuntu.com/ubuntu noble-updates main universe' 'deb http://security.ubuntu.com/ubuntu noble-security main universe' > /etc/apt/sources.list
if test -f /etc/apt/sources.list.d/ubuntu.sources; then
  mv /etc/apt/sources.list.d/ubuntu.sources /etc/apt/sources.list.d/ubuntu.sources.perfumer-original
fi
mkdir -p /etc/apt/apt.conf.d
printf '%s\n' 'Acquire::Retries "3";' 'Acquire::http::Timeout "45";' 'Acquire::https::Timeout "45";' 'APT::Get::AllowUnauthenticated "false";' > /etc/apt/apt.conf.d/90perfumer
# Prevent package post-install scripts from starting services in this compute distro.
printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d
chmod 755 /usr/sbin/policy-rc.d
echo 'PERFUMER_PHASE Repairing an interrupted package installation if necessary'
dpkg --configure -a
echo 'PERFUMER_PHASE Downloading verified Ubuntu package indexes'
apt-get -o APT::Update::Error-Mode=any update
echo 'PERFUMER_PHASE Installing the small Python bootstrap in the private environment'
apt-get -y --no-install-recommends install python3 ca-certificates
else
  echo 'PERFUMER_PHASE Reusing the verified Python and certificate bootstrap'
fi
mkdir -p "$1/notices/ubuntu-packages"
dpkg-query -W -f='${binary:Package}\t${Version}\t${source:Package}\t${source:Version}\n' > "$1/notices/installed-packages.tsv"
for package in python3 ca-certificates; do
  if test -f "/usr/share/doc/$package/copyright"; then
    cp "/usr/share/doc/$package/copyright" "$1/notices/ubuntu-packages/$package-copyright"
  fi
done
echo 'PERFUMER_PHASE Extracting pinned Quantum ESPRESSO 7.5 and MPI binaries; no compilation'
mkdir -p /opt/perfumer-tools
cp "$1/tools/micromamba" /opt/perfumer-tools/micromamba
chmod 755 /opt/perfumer-tools/micromamba
export MAMBA_ROOT_PREFIX=/opt/perfumer-mamba
python3 - "$1" <<'PY'
import hashlib, json, pathlib, sys
root=pathlib.Path(sys.argv[1]); packages=json.loads((root/'conda-lock.json').read_text())['packages']
# Micromamba stores decoded channel URLs in conda-meta; raw spaces then break a
# later Resume. A stable private Linux alias keeps every local URL space-free.
alias=pathlib.Path('/opt/perfumer-package-downloads')
if alias.is_symlink():
 assert alias.resolve()==(root/'downloads').resolve(), 'Unexpected package cache alias'
elif alias.exists():
 raise RuntimeError('Unexpected package cache path')
else:
 alias.symlink_to(root/'downloads', target_is_directory=True)
lines=['@EXPLICIT']
for package in packages:
 file=root/'downloads'/package['name']
 assert hashlib.file_digest(file.open('rb'),'sha256').hexdigest()==package['sha256'], package['name']
 uri=(alias/package['name']).as_uri()
 lines.append(uri+'#'+package['sha256'])
 # Normalize this installer's old local metadata as well when resuming a profile.
 record=pathlib.Path('/opt/perfumer-qe/conda-meta')/(package['package']+'-'+package['version']+'-'+package['build']+'.json')
 if record.is_file():
  data=json.loads(record.read_text())
  assert data.get('sha256')==package['sha256'], 'Unexpected installed package: '+package['name']
  if data.get('channel','').startswith('file:'):
   data['channel']=alias.as_uri(); data['url']=uri
   record.write_text(json.dumps(data,indent=2))
(root/'conda-explicit-local.txt').write_text('\n'.join(lines)+'\n')
PY
if test -f /opt/perfumer-qe/conda-meta/history; then
  /opt/perfumer-tools/micromamba install --offline --no-rc -y -p /opt/perfumer-qe -f "$1/conda-explicit-local.txt"
else
  /opt/perfumer-tools/micromamba create --offline --no-rc -y -p /opt/perfumer-qe -f "$1/conda-explicit-local.txt"
fi
mkdir -p "$1/notices/conda-packages"
python3 - "$1" <<'PY'
import json, pathlib, shutil, sys
root=pathlib.Path(sys.argv[1]); target=root/'notices'/'conda-packages'
for item in pathlib.Path('/opt/perfumer-qe/conda-meta').glob('*.json'):
 shutil.copy2(item,target/item.name)
for cache in pathlib.Path('/opt/perfumer-mamba/pkgs').iterdir():
 licenses=cache/'info'/'licenses'
 if licenses.is_dir(): shutil.copytree(licenses,target/cache.name,dirs_exist_ok=True)
 recipes=cache/'info'/'recipe'
 if recipes.is_dir(): shutil.copytree(recipes,target/cache.name/'recipe',dirs_exist_ok=True)
PY
echo 'PERFUMER_PHASE Quantum ESPRESSO 7.5 binary environment installed; verifying the runtime'
