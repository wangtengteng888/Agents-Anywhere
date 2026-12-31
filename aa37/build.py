"""Build the community Windows x64 package from a clean checkout."""
from pathlib import Path
import hashlib,os,sys,shutil,subprocess,zipfile
if not __debug__:
    raise RuntimeError("Run Python without -O")
archive=Path(sys.argv[1]).resolve()
os.chdir(Path(__file__).resolve().parent)
if sys.platform!='win32' or Path('work').exists():
    raise SystemExit('Use a fresh Windows x64 checkout with no aa37/work directory')
with archive.open('rb') as f:
    digest=hashlib.file_digest(f,'sha256').hexdigest()
if digest!=Path('runtime.sha256').read_text().split()[0]:
    raise SystemExit('Wrong runtime input archive')
def run(*args):
    subprocess.run(args,check=True)
run(shutil.which('npm.cmd'),'install','--ignore-scripts','--omit=optional','--legacy-peer-deps',
    '--no-package-lock','--no-audit','--no-fund')
with zipfile.ZipFile(archive) as z:
    z.extractall('work')
run('node','compile.mjs')
tests=sorted(str(p) for p in Path('.').glob('*.test.mjs'))
for area,names in [('connector','codex-store codex-phone-route codex-handoff-lab codex-desktop-queue codex-watch-monitor handoff-presence'),
                   ('desktop','paired-session queue-recovery')]:
    tests.extend(f'work/{area}-v3/dist/tests/{name}.test.js' for name in names.split())
run('node','--test','--test-reporter=spec',*tests)
run(sys.executable,'installer.py')
