from pathlib import Path
import csv,hashlib,json,sys,subprocess,re,os
root=Path(__file__).resolve().parent
os.chdir(root)
src=root/'work/app'
manifest=json.loads(Path('work/manifest.json').read_text())
assert len(manifest)==151
def hashfile(p):
    with open(p,'rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
def audit(d):
    assert d.resolve()==d and d.is_dir()
    stack=[d]
    got={}
    while stack:
        for f in stack.pop().iterdir():
            assert not f.lstat().st_file_attributes&1024
            if f.is_dir():stack.append(f)
            else:got[str(f.relative_to(d))]=hashfile(f)
    assert got==manifest
if __name__=='__main__':
    audit(src)
    dirs=set()
    files=[]
    delete=[]
    for name in sorted(manifest):
        assert not any(c in name for c in '$"\n\r') and not re.search(r'(?i)frpc\.exe|\.sqlite|\.db$|credential|desktop-paired|auth\.json|secure-store|\.env$',name)
        p=Path(name)
        dirs.update(str(parent) for parent in p.parents if str(parent)!='.')
        parent=str(p.parent) if p.parent!=Path('.') else ''
        files.extend([f'SetOutPath "$INSTDIR\\{parent}"',f'File "{src/p}"'])
        delete.append(f'Delete "$INSTDIR\\{name}"')
    ordered=sorted(dirs,key=lambda d:(len(Path(d).parts),d))
    guards=[f'!insertmacro PlainDirectory "$INSTDIR\\{d}"' for d in ordered]
    delete.extend(f'RMDir "$INSTDIR\\{d}"' for d in reversed(ordered))
    for k,data in [('install',files),('checkdirs',guards),('uninstall',delete)]:
        Path(k+'.nsh').write_text('\n'.join(data)+'\n',encoding='utf-8-sig')
    Path('release').mkdir(exist_ok=True)
    subprocess.run([os.environ.get('MAKENSIS','makensis.exe'),'/V2','/INPUTCHARSET','UTF8','aa37.nsi'],check=True)
    out=Path('release/AA43-Windows-x64-Setup.exe')
    digest=hashfile(out)
    print(out,out.stat().st_size,digest)
    out.with_suffix('.exe.sha256').write_text(digest+'  '+out.name+'\n',encoding='ascii')
