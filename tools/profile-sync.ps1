# profile-sync.ps1 - keep his Chrome profile alive across sessions.
#
#   -Mode restore   put the saved profile back before anyone connects
#   -Mode save      prune, zip, verify, then rotate the saved copy in the private repo
#   -Mode loop      save every five minutes while the session is open
#
# Rules, learned the hard way on this machine:
#   the new copy is written and verified BEFORE the old one is touched;
#   two generations only; caches are pruned so the sign-in stays small.

param(
  [Parameter(Mandatory = $true)][ValidateSet('restore', 'save', 'loop')][string]$Mode,
  [string]$WorkRepo = "$env:RUNNER_TEMP\desk-work",
  [string]$Profile = "C:\Users\desk\AppData\Local\Google\Chrome\User Data",
  [int]$CapMb = 120,
  [int]$IntervalSeconds = 300
)

$ErrorActionPreference = "Stop"
$MachineDir = Join-Path $WorkRepo "machine"
$Current = Join-Path $MachineDir "chrome-profile.zip"
$Previous = Join-Path $MachineDir "chrome-profile.prev.zip"

function Clone-OrPull {
  if (-not (Test-Path (Join-Path $WorkRepo ".git"))) {
    if (-not $env:WORK_TOKEN) { throw "WORK_TOKEN is not set, so the private repo cannot be reached" }
    git clone --quiet "https://x-access-token:$($env:WORK_TOKEN)@github.com/bebo20000009-ai/desk-work.git" $WorkRepo
  } else {
    git -C $WorkRepo pull --quiet --rebase 2>$null
  }
  New-Item -ItemType Directory -Force -Path $MachineDir | Out-Null
}

function Prune($root) {
  $caches = @(
    "Default\Cache", "Default\Code Cache", "Default\GPUCache", "Default\DawnCache",
    "Default\DawnGraphiteCache", "Default\DawnWebGPUCache", "Default\GrShaderCache",
    "Default\Service Worker\CacheStorage", "Default\Service Worker\ScriptCache",
    "Default\Media Cache", "ShaderCache", "GraphiteDawnCache", "GrShaderCache",
    "Crashpad", "BrowserMetrics", "OptimizationHints", "Safe Browsing",
    "component_crx_cache", "extensions_crx_cache", "Default\blob_storage"
  )
  $freed = 0
  foreach ($c in $caches) {
    $p = Join-Path $root $c
    if (Test-Path $p) {
      $freed += (Get-ChildItem $p -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
      Remove-Item $p -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  Get-ChildItem $root -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Length -gt 25MB -and $_.FullName -notmatch 'Local Storage|IndexedDB' } |
    ForEach-Object { $freed += $_.Length; Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }
  return [math]::Round($freed / 1MB, 1)
}

function Build-Zip($root, $zip) {
  if (Test-Path $zip) { Remove-Item $zip -Force }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::CreateFromDirectory($root, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)
  return (Get-Item $zip).Length
}

function Verify-Zip($zip) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $z = [IO.Compression.ZipFile]::OpenRead($zip)
  try {
    $names = $z.Entries | ForEach-Object { ($_.FullName -replace '\\', '/').Trim('/') }
    $hasState = ($names | Where-Object { $_ -eq 'Local State' }).Count -gt 0
    $hasPrefs = ($names | Where-Object { $_ -eq 'Default/Preferences' }).Count -gt 0
    # Preferences is written on a clean Chrome shutdown, and this machine kills Chrome, so its
    # absence is normal. Local State plus a real file count is what makes a profile a profile.
    if (-not $hasState) { throw "the new zip has no Local State, so it is not a Chrome profile (first entries: $($names | Select-Object -First 8 | Join-String -Separator ', '))" }
    if ($names.Count -lt 100) { throw "the new zip has only $($names.Count) entries, that is not a profile" }
    if (-not $hasPrefs) { Write-Host "note: no Default/Preferences in the new zip (Chrome was not shut down cleanly); Local State is there, so the sign-in is safe" }
    return $names.Count
  } finally { $z.Dispose() }
}

function Save-Profile {
  if (-not (Test-Path $Profile)) { Write-Host "no profile at $Profile yet, nothing to save"; return }
  Clone-OrPull
  $stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmss")
  $new = Join-Path $env:RUNNER_TEMP "chrome-profile-$stamp.zip"

  $freed = Prune $Profile
  $size = Build-Zip $Profile $new
  Write-Host "profile zipped: $([math]::Round($size/1MB,1)) MB / $size bytes (pruned $freed MB of cache)"

  if ($size -gt ($CapMb * 1MB)) {
    Write-Host "over the $CapMb MB cap; pruning again and retrying once"
    Prune $Profile | Out-Null
    $size = Build-Zip $Profile $new
    Write-Host "after the second prune: $([math]::Round($size/1MB,1)) MB"
    if ($size -gt ($CapMb * 1MB)) { throw "the profile is still $([math]::Round($size/1MB,1)) MB after pruning; not saving over the good copy" }
  }

  $entries = Verify-Zip $new
  Write-Host "new zip verified: $entries entries, $([math]::Round($size/1MB,1)) MB / $size bytes"

  # only now is the good copy touched, and it becomes the previous generation
  if (Test-Path $Current) { Copy-Item $Current $Previous -Force }
  Copy-Item $new $Current -Force
  Remove-Item $new -Force

  Set-Location $WorkRepo
  git config user.name "bebo-session"
  git config user.email "bebo20000009@gmail.com"
  git add -A machine
  git commit -q -m "profile $stamp ($([math]::Round($size/1MB,1)) MB)" 2>$null
  if ($LASTEXITCODE -ne 0) { Write-Host "nothing changed to save"; return }
  git -C $WorkRepo push --quiet origin HEAD:main
  if ($LASTEXITCODE -ne 0) { throw "the push failed; the previous copy in the repo is untouched" }
  Write-Host "saved to desk-work: machine/chrome-profile.zip ($([math]::Round($size/1MB,1)) MB / $size bytes), previous kept as chrome-profile.prev.zip"
}

function Restore-Profile {
  Clone-OrPull
  if (-not (Test-Path $Current)) { Write-Host "no saved profile yet: this session starts signed out"; return }
  if (Test-Path (Join-Path $Profile "Local State")) { Write-Host "a profile is already in place, leaving it alone"; return }
  New-Item -ItemType Directory -Force -Path $Profile | Out-Null
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($Current, $Profile)
  $bytes = (Get-Item $Current).Length
  Write-Host "profile restored from desk-work ($([math]::Round($bytes/1MB,1)) MB / $bytes bytes)"
}

switch ($Mode) {
  "restore" { Restore-Profile }
  "save" { Save-Profile }
  "loop" {
    Write-Host "saving the profile every $IntervalSeconds seconds"
    while ($true) {
      Start-Sleep -Seconds $IntervalSeconds
      try { Save-Profile } catch { Write-Host "save failed: $($_.Exception.Message)" }
    }
  }
}
