$ErrorActionPreference='Stop'
$root=$PSScriptRoot
if ((Get-Location).Path -ne $root){throw 'unexpected path'}
$exe=Join-Path $root 'release\AA43-Windows-x64-Setup.exe'
$dest=Join-Path $env:LOCALAPPDATA 'Programs\AgentsAnywhere-AA43'
$key='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\AgentsAnywhere-AA43'
$shortcuts=@([Environment]::GetFolderPath('Programs'),[Environment]::GetFolderPath('DesktopDirectory')) | ForEach-Object {Join-Path $_ 'Agents Anywhere AA43.lnk'}
$targets=@($dest,$key)+$shortcuts
foreach($p in $targets){if(Test-Path -LiteralPath $p){throw "Existing $p"}}
if((Get-FileHash -LiteralPath $exe).Hash -ne ((Get-Content -LiteralPath "$exe.sha256") -split ' ')[0]){throw 'bad hash'}
function Invoke-AA43Check([string]$program,[int]$expected){
 $proc=Start-Process -FilePath $program -ArgumentList '/S' -WindowStyle Hidden -PassThru -Wait
 "exit $($proc.ExitCode) $program"
 if ($proc.ExitCode -ne $expected){throw 'unexpected installer status'}
}
Invoke-AA43Check $exe 0
$dir=Get-Item -LiteralPath $dest
if($dir.FullName -ne $dest -or $dir.LinkType -or (Get-ItemPropertyValue -LiteralPath $key -Name InstallLocation) -ne $dest){throw 'install location'}
$ws=New-Object -ComObject WScript.Shell
foreach($s in $shortcuts){if(!(Test-Path -LiteralPath $s) -or $ws.CreateShortcut($s).TargetPath -ne (Join-Path $dest 'Agents Anywhere.exe')){throw "Shortcut $s"}}
"Both shortcuts and uninstall registration verified"
Invoke-AA43Check $exe 4
$manifest=Get-Content -LiteralPath ./work/manifest.json -Raw | ConvertFrom-Json -AsHashtable
if ($manifest.Count -ne 151){throw 'count'}
$items=Get-ChildItem -LiteralPath $dest -Recurse -Force
if (($items | Where-Object LinkType) -or ($items|Where-Object {!$_.PSIsContainer}).Count -ne 152){throw 'unexpected files'}
foreach($item in $manifest.GetEnumerator()){
 if ((Get-FileHash -LiteralPath (Join-Path $dest $item.Key)).Hash -ne $item.Value){throw "wrong $($item.Key)"}
}
"151/151 SHA-256 OK, only extra file is Uninstall-AA43.exe"
Invoke-AA43Check (Join-Path $dest 'Uninstall-AA43.exe') 0
Start-Sleep -Seconds 2
foreach($p in $targets){if(Test-Path -LiteralPath $p){throw "leftover $p"}}
"Uninstalled test copy."
