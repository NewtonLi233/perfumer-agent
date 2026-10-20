"""Prepare verified downloads in the private QE profile; no installed Python deps."""
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import shutil
import sys
import tarfile


def prepare_root(archive, target, token):
    target = Path(target)
    partial = target.with_suffix('.partial')
    with tarfile.open(archive, 'r:gz') as source, tarfile.open(partial, 'w') as dest:
        for member in source:
            # Ubuntu's official rootfs intentionally contains Linux symlinks.
            dest.addfile(member, source.extractfile(member) if member.isfile() else None)
        for name, text in {
            'etc/perfumer-qe-owner': token + '\n',
            'etc/wsl.conf': '[boot]\nsystemd=false\n[automount]\nenabled=true\nroot=/mnt/\n[interop]\nappendWindowsPath=false\n[user]\ndefault=root\n',
        }.items():
            data = text.encode('utf-8')
            member = tarfile.TarInfo(name)
            member.mode = 0o644
            member.size = len(data)
            dest.addfile(member, io.BytesIO(data))
    partial.replace(target)


def prepare_pseudos(archive, target, metadata_file):
    target = Path(target)
    target.mkdir(parents=True, exist_ok=True)
    metadata = json.loads(Path(metadata_file).read_text(encoding='utf-8'))
    with tarfile.open(archive, 'r:gz') as source:
        # Never extract links or arbitrary archive paths onto the Windows host.
        members = {}
        for member in source:
            name = Path(member.name).name
            if member.isfile():
                if name in members:
                    raise ValueError('Duplicate pseudopotential basename: ' + name)
                members[name] = member
        for symbol, info in metadata.items():
            name = info['filename']
            if not name or name != Path(name).name or '/' in name or '\\' in name:
                raise ValueError('Unsafe pseudopotential filename')
            if not (float(info['cutoff_wfc']) > 0 and float(info['cutoff_rho']) > 0):
                raise ValueError('Invalid SSSP cutoffs')
            member = members[name]
            with source.extractfile(member) as stream:
                data = stream.read()
            if hashlib.md5(data).hexdigest() != info['md5']:
                raise ValueError('SSSP checksum mismatch: ' + name)
            output = target / name
            if output.exists() and hashlib.md5(output.read_bytes()).hexdigest() == info['md5']:
                continue
            temporary = output.with_suffix(output.suffix + '.partial')
            temporary.write_bytes(data)
            temporary.replace(output)
    print(json.dumps({'pseudopotentials': len(metadata), 'verified': True}), flush=True)


def prepare_micromamba(archive, root):
    root = Path(root)
    copied = []
    with tarfile.open(archive, 'r:bz2') as source:
        for member in source:
            name = PurePosixPath(member.name)
            if name.is_absolute() or '..' in name.parts or '\\' in member.name:
                raise ValueError('Unsafe micromamba archive path')
            if not member.isfile():
                continue
            if str(name) == 'bin/micromamba':
                target = root / 'tools' / 'micromamba'
            elif name.parts[:2] == ('info', 'licenses'):
                target = root / 'notices' / 'micromamba' / Path(*name.parts[2:])
            else:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with source.extractfile(member) as content, target.open('wb') as output:
                shutil.copyfileobj(content, output)
            copied.append(str(name))
    if 'bin/micromamba' not in copied or not any(n.startswith('info/licenses/') for n in copied):
        raise ValueError('Micromamba executable or upstream license files are missing')


if __name__ == '__main__':
    if sys.argv[1] == 'rootfs':
        prepare_root(*sys.argv[2:])
    elif sys.argv[1] == 'pseudos':
        prepare_pseudos(*sys.argv[2:])
    elif sys.argv[1] == 'micromamba':
        prepare_micromamba(*sys.argv[2:])
    else:
        raise ValueError('Unknown operation')
