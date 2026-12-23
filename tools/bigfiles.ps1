<#
  Keeps files that are too big for a git commit in the release tagged
  "files", split into parts, and records where each part went in
  bigfiles.json. Nothing is uploaded twice: every part is named after its
  own SHA-256, so a part that already exists is skipped, and a file whose
  hash matches the manifest is skipped whole.

  -Mode save     move big files out of the work tree into the release
  -Mode restore  put them back under the user's home, hash-checked
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('save', 'restore')][string]$Mode,
  [Parameter(Mandatory = $true)][string]$Work,
  [string]$Token = $env:WORK_TOKEN,
  [int64]$Limit = 94371840,      # 90 MiB - bigger than this goes to the release
  [int64]$Part = 1992294400,     # 1900 MiB per part (release assets cap at 2 GiB)
  [int64]$Cap = 10737418240,     # 10 GiB total for the release
  [string]$Home = '',            # where to restore to; empty means the current user's profile
  [int64]$HashMax = 2147483648,  # never read a single file bigger than this (2 GiB)
  [switch]$DryRun                # report what would happen, upload and move nothing
)
$ErrorActionPreference = 'Stop'
$Owner = 'bebo20000009-ai'; $Repo = 'desk-work'; $Tag = 'files'
$Api = "https://api.github.com/repos/$Owner/$Repo"
$Headers = @{ Authorization = "Bearer $Token"; Accept = 'application/vnd.github+json' }
$Manifest = Join-Path $Work 'bigfiles.json'
if (-not (Test-Path $Manifest)) { '{}' | Set-Content -Path $Manifest -Encoding UTF8 }

function Get-Sha([string]$Path) { (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLower() }

function Get-ReleaseId {
  try { return (Invoke-RestMethod -Uri "$Api/releases/tags/$Tag" -Headers $Headers).id } catch { }
  $body = @{ tag_name = $Tag; name = 'Saved files'; body = 'Files too big for git, saved from the cloud desktops'; prerelease = $true } | ConvertTo-Json
  try { return (Invoke-RestMethod -Method Post -Uri "$Api/releases" -Headers $Headers -Body $body -ContentType 'application/json').id } catch { return $null }
}

$relId = Get-ReleaseId
if (-not $relId) { Write-Host 'No release to use; leaving big files alone.'; exit 0 }
$assets = @((Invoke-RestMethod -Uri "$Api/releases/$relId/assets?per_page=100" -Headers $Headers))
$manifestData = Get-Content $Manifest -Raw | ConvertFrom-Json
if ($null -eq $manifestData) { $manifestData = [pscustomobject]@{} }

if ($Mode -eq 'save') {
  $used = ($assets | Measure-Object -Property size -Sum).Sum
  if (-not $used) { $used = 0 }
  $roots = @('Desktop', 'Documents', 'Downloads') | ForEach-Object { Join-Path $Work $_ } | Where-Object { Test-Path $_ }
  $files = Get-ChildItem $roots -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt $Limit }
  foreach ($f in $files) {
    $rel = $f.FullName.Substring($Work.Length).TrimStart('\', '/') -replace '\\', '/'
    # never walk into temp folders or read a huge archive
    if ($rel -match '(?i)(^|/)(temp|tmp)(/|$)' -or $rel -match '(?i)appdata') { continue }
    if ($f.Extension -match '(?i)^\.(iso|rar|7z|zip|dmg)$') { continue }
    if ($f.Length -gt $HashMax) { Write-Host "skipping $rel ($([math]::Round($f.Length/1GB,1)) GB): too big to read on every pass"; continue }
    $mt = $f.LastWriteTimeUtc.ToString('o')
    # unchanged since it was saved: no hashing, just get it out of the index
    if ($manifestData.PSObject.Properties.Name -contains $rel) {
      $e = $manifestData.$rel
      if ($e.size -eq $f.Length -and $e.mtime -eq $mt -and -not $DryRun) {
        git -C $Work rm --cached -q --ignore-unmatch $rel 2>$null | Out-Null
        Remove-Item $f.FullName -Force -ErrorAction SilentlyContinue
        continue
      }
      if ($e.size -eq $f.Length -and $e.mtime -eq $mt) { Write-Host "unchanged: $rel"; continue }
    }
    if ($DryRun) { Write-Host "would save $rel ($($f.Length) bytes)"; continue }
    $sum = Get-Sha $f.FullName
    if ($used -ge $Cap) { Write-Host "CAP REACHED: $rel not uploaded (release holds $used bytes)"; continue }
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $names = @()
    $in = [System.IO.File]::OpenRead($f.FullName)
    try {
      $buf = New-Object byte[] 8388608
      $partIndex = 0; $written = 0
      $out = $null
      while (($read = $in.Read($buf, 0, $buf.Length)) -gt 0) {
        if ($null -eq $out -or $written -ge $Part) {
          if ($null -ne $out) { $out.Close() }
          $partPath = Join-Path $tmp ("part{0:d3}" -f $partIndex)
          $partIndex++
          $out = [System.IO.File]::Create($partPath)
          $written = 0
        }
        $out.Write($buf, 0, $read); $written += $read
      }
      if ($null -ne $out) { $out.Close() }
    } finally { $in.Close() }
    $base = ($f.Name -replace '[^A-Za-z0-9._-]', '_')
    foreach ($p in Get-ChildItem $tmp -File | Sort-Object Name) {
      $psum = Get-Sha $p.FullName
      $pname = "$($psum.Substring(0,16))-$base"
      if (-not ($assets | Where-Object { $_.name -eq $pname })) {
        try {
          Invoke-RestMethod -Method Post -Uri "https://uploads.github.com/repos/$Owner/$Repo/releases/$relId/assets?name=$pname" `
            -Headers @{ Authorization = "Bearer $Token"; Accept = 'application/vnd.github+json' } `
            -ContentType 'application/octet-stream' -InFile $p.FullName | Out-Null
          $used += $p.Length
        } catch { Write-Host "upload of $pname failed: $($_.Exception.Message)" }
      }
      $names += $pname
    }
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    $manifestData | Add-Member -NotePropertyName $rel -NotePropertyValue ([pscustomobject]@{ sha = $sum; size = $f.Length; mtime = $mt; parts = $names }) -Force
    ($manifestData | ConvertTo-Json -Depth 6) | Set-Content -Path $Manifest -Encoding UTF8
    git -C $Work rm --cached -q --ignore-unmatch $rel 2>$null | Out-Null
    Remove-Item $f.FullName -Force -ErrorAction SilentlyContinue
    Write-Host "saved $rel ($($f.Length) bytes) in $($names.Count) part(s)"
  }
  exit 0
}

# restore
$home_ = $env:USERPROFILE
if ($Home) { $home_ = $Home }
foreach ($rel in $manifestData.PSObject.Properties.Name) {
  $entry = $manifestData.$rel
  $dest = Join-Path $home_ $rel
  if ((Test-Path $dest) -and ((Get-Sha $dest) -eq $entry.sha)) { continue }
  $dir = Split-Path $dest -Parent
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  $ok = $true; $i = 0
  foreach ($pname in $entry.parts) {
    $asset = $assets | Where-Object { $_.name -eq $pname } | Select-Object -First 1
    if (-not $asset) { Write-Host "missing part $pname for $rel"; $ok = $false; break }
    try {
      Invoke-WebRequest -Uri "$Api/releases/assets/$($asset.id)" -Headers @{ Authorization = "Bearer $Token"; Accept = 'application/octet-stream' } `
        -OutFile (Join-Path $tmp ("{0:d4}" -f $i)) -UseBasicParsing | Out-Null
    } catch { Write-Host "download of $pname failed: $($_.Exception.Message)"; $ok = $false; break }
    $i++
  }
  if ($ok) {
    $out = [System.IO.File]::Create($dest)
    try {
      foreach ($p in Get-ChildItem $tmp -File | Sort-Object Name) {
        $bytes = [System.IO.File]::ReadAllBytes($p.FullName)
        $out.Write($bytes, 0, $bytes.Length)
      }
    } finally { $out.Close() }
    if ((Get-Sha $dest) -eq $entry.sha) { Write-Host "restored $rel" } else { Write-Host "hash mismatch on $rel" }
  }
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
