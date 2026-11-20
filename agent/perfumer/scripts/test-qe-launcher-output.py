"""What the QE launcher writes is read in the encoding it was written in; no process or QE job is started."""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch
import numpy as np
from ase import Atoms
from ase.calculators.singlepoint import SinglePointCalculator

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'python'))
from structures import to_structure
import qe_infer

# The message of wsl.exe for a distribution that does not exist, as a Chinese Windows writes it. Its text has
# characters whose UTF-16LE low byte is 0x0A (上), which must not be taken for a line break.
MISSING = '不存在具有所提供名称的分发。\r\n错误代码： Wsl/Service/WSL_E_DISTRO_NOT_FOUND\r\n以上错误的说明见 https://github.com/microsoft/WSL/issues\r\n'


class ConsoleText(unittest.TestCase):
    def test_utf16_and_utf8_output_read_the_same(self):
        self.assertEqual(qe_infer.console_text(MISSING.encode('utf-16-le')), MISSING)
        self.assertEqual(qe_infer.console_text(b'\xff\xfe' + MISSING.encode('utf-16-le')), MISSING)
        self.assertEqual(qe_infer.console_text(MISSING.encode('utf-8')), MISSING)
        self.assertEqual(qe_infer.console_text(b'\xef\xbb\xbf' + MISSING.encode('utf-8')), MISSING)
        self.assertEqual(qe_infer.console_text(b''), '')

    def test_a_log_with_both_encodings_is_read_line_by_line(self):
        linux = '{"progress": "pw.x started"}\n总能量 -185.53724219 Ry\n'
        data = 'wsl: 检测到上游代理配置。\r\n'.encode('utf-16-le') + linux.encode('utf-8') + MISSING.encode('utf-16-le')
        self.assertEqual(qe_infer.console_text(data), 'wsl: 检测到上游代理配置。\r\n' + linux + MISSING)

    def test_damaged_bytes_do_not_stop_the_reading(self):
        text = qe_infer.console_text(MISSING.encode('utf-16-le')[:-1] + b'\xff')
        self.assertIn('WSL_E_DISTRO_NOT_FOUND', text)
        self.assertEqual(qe_infer.console_text(b'pw.x: \xff\xfe bad byte\n'), 'pw.x: �� bad byte\n')


class LauncherOutput(unittest.TestCase):
    def relax(self, lines, returncode, write_output):
        """relax_qe with the launcher replaced: `lines` is what it writes, as bytes."""
        start = Atoms('Al', positions=[[0, 0, 15]], cell=np.diag([5., 5., 30.]), pbc=[True, True, False])
        parsed = []
        for index in range(2):
            frame = start.copy(); frame.pbc = True
            frame.calc = SinglePointCalculator(frame, energy=-10. - index, forces=np.zeros((1, 3)))
            parsed.append(frame)
        calls = []
        with tempfile.TemporaryDirectory(prefix='perfumer-qe-launcher-') as tmp:
            root = Path(tmp)
            (root / 'Al.UPF').write_text('test pseudo')
            metadata = dict(Al=dict(filename='Al.UPF', md5=hashlib.md5(b'test pseudo').hexdigest(), cutoff_wfc=30, cutoff_rho=240))
            (root / 'metadata.json').write_text(json.dumps(metadata))
            config = dict(pseudo_directory=tmp, pseudo_metadata=str(root / 'metadata.json'), kspacing_inverse_A=.3,
                soc=False, occupations='smearing', smearing='mv', degauss_ry=.02, nstep=100, timeout_seconds=120,
                etot_conv_thr_ry=1e-5, conv_thr_ry=1e-8, electron_maxstep=100, mixing_beta=.3, wsl_distribution='unused', mpi_ranks=1)
            (root / 'qe-config.json').write_text(json.dumps(config))

            def launcher(*args, **kwargs):
                calls.append(kwargs)
                folder = next((root / 'qe').iterdir())
                if write_output:
                    (folder / 'qe.out').write_text('bfgs converged in 2 scf cycles and 1 bfgs steps\nJOB DONE.')
                    (folder / 'runner-status.json').write_text(json.dumps(dict(returncode=0, cancelled=False, timed_out=False)))
                return types.SimpleNamespace(stdout=list(lines), wait=lambda: returncode)

            printed, error, result = io.StringIO(), None, None
            with (patch.object(qe_infer, 'ROOT', root), patch.object(qe_infer.subprocess, 'Popen', side_effect=launcher),
                  patch.object(qe_infer, 'write_espresso_in'),
                  patch.object(qe_infer, 'inspect_structure', return_value=dict(layer_count=1, thickness_A=0)),
                  patch.object(qe_infer, 'read', return_value=parsed if write_output else []),
                  contextlib.redirect_stdout(printed)):
                try:
                    result = qe_infer.relax_qe(to_structure(start), root)
                except RuntimeError as failure:
                    error = str(failure)
            log = next((root / 'qe').iterdir()) / 'launcher.log'
            return result, error, printed.getvalue(), log.read_bytes(), calls[0]

    def test_a_missing_distribution_is_reported_in_readable_text(self):
        # wsl.exe that does not honour WSL_UTF8 writes UTF-16LE; the pipe hands it over in arbitrary pieces.
        data = MISSING.encode('utf-16-le')
        _, error, _, log, call = self.relax([data[:37], data[37:]], 4294967295, write_output=False)
        self.assertTrue(error.startswith('QE_LAUNCH_FAILED: Quantum ESPRESSO stopped before its first ionic step'))
        self.assertIn('Last output: 不存在具有所提供名称的分发。 错误代码： Wsl/Service/WSL_E_DISTRO_NOT_FOUND 以上错误的说明见', error)
        self.assertNotIn('\x00', error); self.assertNotIn('�', error)
        self.assertEqual(log.decode('utf-8'), MISSING, 'The saved launcher log is UTF-8 text')
        self.assertEqual(call['env']['WSL_UTF8'], '1', 'wsl.exe is asked for UTF-8 output')
        self.assertNotIn('text', call); self.assertNotIn('encoding', call)

    def test_the_same_message_in_utf8_reads_the_same(self):
        _, error, _, log, _ = self.relax([line.encode('utf-8') for line in MISSING.splitlines(keepends=True)], 1, write_output=False)
        self.assertIn('Last output: 不存在具有所提供名称的分发。 错误代码： Wsl/Service/WSL_E_DISTRO_NOT_FOUND', error)
        self.assertEqual(log.decode('utf-8'), MISSING)

    def test_progress_lines_are_passed_on_and_other_output_is_only_logged(self):
        lines = ['{"progress": "pw.x started: 真实 DFT 弛豫"}\n'.encode('utf-8'), b'mpirun: note\n', b'{"progress": "QE ionic evaluation 1"}\r\n']
        result, error, printed, log, _ = self.relax(lines, 0, write_output=True)
        self.assertIsNone(error); self.assertTrue(result['converged'])
        self.assertEqual(printed.splitlines(), ['{"progress": "pw.x started: 真实 DFT 弛豫"}', '{"progress": "QE ionic evaluation 1"}'])
        self.assertEqual(log, b''.join(lines))

    def test_a_launcher_that_writes_nothing_still_fails_with_a_reason(self):
        _, error, _, log, _ = self.relax([], 1, write_output=False)
        self.assertTrue(error.endswith('Last output: none'), error); self.assertEqual(log, b'')


if __name__ == '__main__':
    unittest.main(verbosity=2)
