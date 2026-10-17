"""Create a tiny synthetic GeSi input database for tool-to-worker regression."""
import importlib.util
from pathlib import Path
import shutil
import sys

spec = importlib.util.spec_from_file_location('fixtures', Path(__file__).with_name('test-material-library.py'))
fixtures = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixtures)
case = fixtures.ReadOnlyLibraryTests()
case.setUp()
try:
    case.add_record(7)
    destination = Path(sys.argv[1])
    destination.mkdir(parents=True, exist_ok=False)
    for source in case.folder.iterdir():
        shutil.copyfile(source, destination / source.name)
finally:
    case.doCleanups()
