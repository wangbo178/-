param([Parameter(Mandatory = $true)][string]$PythonExe)

$ErrorActionPreference = 'Stop'
$original = Get-Item -LiteralPath $PythonExe
if ($original.PSIsContainer -or $original.Name -ne 'python.exe' -or ($original.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  throw 'Provide an absolute path to a trusted installed python.exe.'
}
$source = $original.Directory.FullName
foreach ($location in @((Join-Path $source 'Lib'), (Join-Path $source 'DLLs'))) {
  $locationItem = Get-Item -LiteralPath $location
  if ($locationItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Python fixture cannot include linked directories.' }
  $linked = Get-ChildItem -LiteralPath $location -Recurse -Force | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } | Select-Object -First 1
  if ($linked) { throw 'Python fixture cannot include linked files.' }
}
$temp = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path.TrimEnd('\')
$fixture = Join-Path $temp ('raccoon-isolation-' + [Guid]::NewGuid().ToString('N'))
$runtime = Join-Path $fixture 'runtime'
$solution = Join-Path $PSScriptRoot '..\Raccoon.slnx'
$hostExe = Join-Path $PSScriptRoot '..\desktop\Raccoon.ExecutionHost\bin\Debug\net10.0-windows\Raccoon.ExecutionHost.dll'
dotnet build $solution --nologo
if ($LASTEXITCODE -ne 0) { throw 'The execution host did not build.' }
try {
  $null = New-Item -Path $runtime -ItemType Directory
  Copy-Item -LiteralPath $original.FullName -Destination $runtime
  Get-ChildItem -LiteralPath $source -File -Filter '*.dll' | ForEach-Object {
    if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked runtime DLL.' }
    Copy-Item -LiteralPath $_.FullName -Destination $runtime
  }
  $lib = Join-Path $runtime 'Lib'; $null = New-Item -Path $lib -ItemType Directory
  Get-ChildItem -LiteralPath (Join-Path $source 'Lib') -Force | Where-Object {
    $_.Name -notin @('site-packages','test','idlelib','tkinter','turtledemo','ensurepip','__pycache__')
  } | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $lib -Recurse }
  $dlls = Join-Path $runtime 'DLLs'; $null = New-Item -Path $dlls -ItemType Directory
  Get-ChildItem -LiteralPath (Join-Path $source 'DLLs') -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $dlls }
  foreach ($mode in @('json','boundaries','broker','memory','output-limit','timeout','cancel')) {
    dotnet $hostExe --probe (Join-Path $runtime 'python.exe') $mode --staged-test-runtime
    if ($LASTEXITCODE -ne 0) { throw "Isolation probe failed: $mode" }
  }
} finally {
  if (Test-Path -LiteralPath $fixture) {
    $target = (Resolve-Path -LiteralPath $fixture).Path
    $targetItem = Get-Item -LiteralPath $target
    if ((Split-Path -Parent $target) -ne $temp -or (Split-Path -Leaf $target) -notmatch '^raccoon-isolation-[0-9a-f]{32}$' -or
        ($targetItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected temporary directory. Inspect manually.' }
    Remove-Item -LiteralPath $target -Recurse -Force
  }
}
