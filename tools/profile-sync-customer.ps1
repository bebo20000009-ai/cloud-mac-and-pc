# One customer's browser profile, kept between sessions.
#
#   restore : fetch machine/customers/<id>/chrome-profile.enc, decrypt, unpack into the profile dir
#   save    : zip the profile (pruning caches), encrypt, verify, rotate two generations, push
#   loop    : save every $IntervalSeconds until the session ends
#
# The machine underneath is a parameter ($ProfileDir, $WorkRepo), not an assumption: the same
# script runs on a GitHub Windows runner or on a rented Windows box.
#
# Nothing here writes a plaintext profile to the repo. The key arrives for one job as
# KITT_PROFILE_KEY and is never stored beside the file.
param(
  [Parameter(Mandatory = $true)][ValidateSet('restore', 'save', 'loop')][string]$Mode,
  [string]$Customer = $env:KITT_CUSTOMER,
  [string]$ProfileDir = $env:KITT_PROFILE_DIR,
  [string]$WorkRepo = $env:KITT_DESK,
  [string]$Branch = 'main',
  [int]$CapMb = 120,
  [int]$IntervalSeconds = 300
)
$ErrorActionPreference = 'Stop'
if (-not $Customer) { throw 'no customer id: KITT_CUSTOMER is empty' }
if (-not $ProfileDir) { throw 'no profile dir: KITT_PROFILE_DIR is empty' }
if (-not $WorkRepo) { throw 'no work repo: KITT_DESK is empty' }
if (-not $env:KITT_PROFILE_KEY) { throw 'no profile key: KITT_PROFILE_KEY is empty' }

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$crypt = Join-Path $here 'profile-crypt.ps1'
$MachineDir = Join-Path $WorkRepo "machine/customers/$Customer"
$Current = Join-Path $MachineDir 'chrome-profile.enc'
$Previous = Join-Path $MachineDir 'chrome-profile.prev.enc'

function Clone-Or-Pull {
  if (-not (Test-Path (Join-Path $WorkRepo '.git'))) {
    $url = $env:KITT_DESK_URL
    if (-not $url) { throw 'no work repo url: KITT_DESK_URL is empty' }
    git clone --quiet --depth 1 --branch $Branch $url $WorkRepo | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'could not clone the private work repo' }
  } else {
    Push-Location $WorkRepo
    git fetch --quiet origin $Branch | Out-Null
    git reset --quiet --hard "origin/$Branch" | Out-Null
    Pop-Location
  }
  New-Item -ItemType Directory -Force -Path $MachineDir | Out-Null
}

function Prune($root) {
  $patterns = @('Cache\*', 'Code Cache\*', 'GPUCache\*', 'GrShaderCache\*', 'ShaderCache\*', 'DawnGraphiteCache\*', 'DawnWebGPUCache\*', 'Service Worker\CacheStorage\*', 'component_crx_cache\*', 'optimization_guide_model_store\*')
  $before = 0; $after = 0
  foreach ($p in $patterns) {
    Get-ChildItem -Path (Join-Path $root $p) -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object {
      if (-not $_.PSIsContainer) { $before += $_.Length }
    }
  }
  foreach ($p in $patterns) { Remove-Item -Path (Join-Path $root $p) -Recurse -Force -ErrorAction SilentlyContinue }
  foreach ($p in $patterns) {
    Get-ChildItem -Path (Join-Path $root $p) -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object {
      if (-not $_.PSIsContainer) { $after += $_.Length }
    }
  }
  return [math]::Round(($before - $after) / 1MB, 1)
}

function Build-Zip($root, $zip) {
  if (Test-Path $zip) { Remove-Item $zip -Force }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::CreateFromDirectory($root, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)
  return (Get-Item $zip).Length
}

function Zip-Entries($zip) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $z = [IO.Compression.ZipFile]::OpenRead($zip)
  try { return $z.Entries.Count } finally { $z.Dispose() }
}

function Save-Profile {
  if (-not (Test-Path $ProfileDir)) { Write-Host 'no profile yet, nothing to save'; return }
  Clone-Or-Pull
  $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmss')
  $zip = Join-Path $env:RUNNER_TEMP "profile-$Customer-$stamp.zip"
  $enc = Join-Path $env:RUNNER_TEMP "profile-$Customer-$stamp.enc"

  $freed = Prune $ProfileDir
  $size = Build-Zip $ProfileDir $zip
  Write-Host "profile zipped: $size bytes (pruned $freed MB of cache)"

  if ($size -gt ($CapMb * 1MB)) {
    Write-Host "over the $CapMb MB cap; pruning again and retrying once"
    Prune $ProfileDir | Out-Null
    $size = Build-Zip $ProfileDir $zip
    if ($size -gt ($CapMb * 1MB)) { throw "the profile is still $size bytes after pruning; not saving over the good copy" }
  }

  & $crypt -Mode encrypt -In $zip -Out $enc
  if ($LASTEXITCODE -ne 0) { throw 'the profile could not be encrypted' }

  # verify the file we are about to publish: decrypt it back and count what is inside
  $check = Join-Path $env:RUNNER_TEMP "profile-$Customer-check.zip"
  & $crypt -Mode decrypt -In $enc -Out $check
  if ($LASTEXITCODE -ne 0) { throw 'the new profile file did not decrypt; the previous copy is untouched' }
  $entries = Zip-Entries $check
  if ($entries -lt 1) { throw 'the new profile file is empty; the previous copy is untouched' }
  Remove-Item $check -Force -ErrorAction SilentlyContinue
  Write-Host "new profile file verified: $entries entries, $((Get-Item $enc).Length) bytes encrypted"

  if (Test-Path $Current) { Copy-Item $Current $Previous -Force }
  Copy-Item $enc $Current -Force
  Remove-Item $zip, $enc -Force -ErrorAction SilentlyContinue

  Push-Location $WorkRepo
  git config user.name 'kitt-lane'
  git config user.email 'lane@andriahq.cv'
  git add --all machine
  git commit -q -m "profile $Customer $stamp" 2>$null
  if ($LASTEXITCODE -ne 0) { Pop-Location; Write-Host 'nothing changed to save'; return }
  git push --quiet origin "HEAD:$Branch"
  $pushCode = $LASTEXITCODE
  Pop-Location
  if ($pushCode -ne 0) { throw 'the push failed; the previous copy in the repo is untouched' }
  Write-Host "saved machine/customers/$Customer/chrome-profile.enc ($((Get-Item $Current).Length) bytes), previous kept as chrome-profile.prev.enc"
}

function Restore-Profile {
  Clone-Or-Pull
  if (-not (Test-Path $Current)) { Write-Host 'no saved profile for this customer: the session starts signed out'; return }
  if (Test-Path (Join-Path $ProfileDir 'Local State')) { Write-Host 'a profile is already in place, leaving it alone'; return }
  New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null
  $zip = Join-Path $env:RUNNER_TEMP "restore-$Customer.zip"
  & $crypt -Mode decrypt -In $Current -Out $zip
  if ($LASTEXITCODE -ne 0) { throw 'the saved profile did not decrypt with this key; starting signed out would be wrong, so stopping' }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($zip, $ProfileDir)
  Remove-Item $zip -Force -ErrorAction SilentlyContinue
  $bytes = (Get-Item $Current).Length
  Write-Host "profile restored from machine/customers/$Customer ($bytes bytes encrypted)"
}

switch ($Mode) {
  'restore' { Restore-Profile }
  'save' { Save-Profile }
  'loop' {
    Write-Host "saving the profile every $IntervalSeconds seconds"
    while ($true) {
      Start-Sleep -Seconds $IntervalSeconds
      try { Save-Profile } catch { Write-Host "save failed: $($_.Exception.Message)" }
    }
  }
}
