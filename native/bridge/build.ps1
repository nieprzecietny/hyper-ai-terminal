# Builds hat-bridge.exe (.NET Framework 4.8, x64) into native/bridge/dist/.
# Needs a .NET SDK (any of 8/10/11) and the .NET Framework 4.8 targeting pack; no NuGet packages.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File native/bridge/build.ps1 [-Configuration Release]
param(
    [string]$Configuration = 'Release'
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$dist = Join-Path $root 'dist'
$out = Join-Path $root "bin\$Configuration"

$dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
if ($null -eq $dotnet) { throw 'dotnet (a .NET SDK) is required to build hat-bridge.exe' }

$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:DOTNET_NOLOGO = '1'
$env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE = '1'

& $dotnet.Source build (Join-Path $root 'HatBridge.csproj') -c $Configuration -nologo -v:minimal "-p:OutputPath=$out\" | Write-Host
if ($LASTEXITCODE -ne 0) { throw "dotnet build failed with exit code $LASTEXITCODE" }

New-Item -ItemType Directory -Force $dist | Out-Null
# Only the exe ships; UIAutomationClient/WindowsBase come from the .NET Framework in Windows.
$files = @(Get-Item (Join-Path $out 'hat-bridge.exe')) + @(Get-ChildItem $out -Filter *.dll -ErrorAction SilentlyContinue)
foreach ($f in $files) {
    try { Copy-Item $f.FullName $dist -Force }
    catch { throw "Cannot replace $(Join-Path $dist $f.Name): it is in use. Stop running hat-bridge processes and build again." }
}
# Remove anything that is no longer part of the output.
$keep = $files | ForEach-Object { $_.Name }
Get-ChildItem $dist | Where-Object { $keep -notcontains $_.Name } | Remove-Item -Recurse -Force
Write-Host "hat-bridge.exe -> $dist"
