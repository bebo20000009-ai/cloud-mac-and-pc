# Nizam capture, run inside his own session.
$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes
$out = Join-Path $env:USERPROFILE 'Desktop\nizam-capture'
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory -Force -Path $out | Out-Null
$log = Join-Path $out 'meta.txt'

$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$dpi = (Get-ItemProperty 'HKCU:\Control Panel\Desktop\WindowMetrics' -Name AppliedDPI -ErrorAction SilentlyContinue).AppliedDPI
if (-not $dpi) { $dpi = 96 }
"screen: $($b.Width)x$($b.Height)" | Set-Content $log
"applied_dpi: $dpi (96=100%, 144=150%)" | Add-Content $log
"scale: $([math]::Round($dpi/96*100))%" | Add-Content $log
(Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, BuildNumber | Format-List | Out-String) | Add-Content $log

function Shot($name) {
  Start-Sleep -Milliseconds 900
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
  $bmp.Save((Join-Path $out "$name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
  "shot $name" | Add-Content $log
}

$wsh = New-Object -ComObject WScript.Shell

$wsh.SendKeys("^+{ESC}")
Start-Sleep -Milliseconds 800
Shot 'desktop'

$wsh.SendKeys("^{ESC}")
Start-Sleep -Seconds 3
Shot 'start'
$uia = Join-Path $out 'start-menu-uia.txt'
"screen: $($b.Width)x$($b.Height)" | Set-Content $uia
$root = [System.Windows.Automation.AutomationElement]::RootElement
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
"top windows: $($wins.Count)" | Add-Content $uia
$start = $null
foreach ($w in $wins) {
  try {
    "{0}`t{1}`t{2}" -f $w.Current.Name, $w.Current.ClassName, $w.Current.BoundingRectangle | Add-Content $uia
    if ($w.Current.ClassName -match 'CoreWindow' -and $w.Current.BoundingRectangle.Width -gt 200) { $start = $w }
  } catch { }
}
if ($start) {
  "start window: $($start.Current.Name) / $($start.Current.ClassName)" | Add-Content $uia
  $all = $start.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  "elements: $($all.Count)" | Add-Content $uia
  "name`tcontroltype`tx`ty`twidth`theight" | Add-Content $uia
  foreach ($e in $all) {
    try {
      $r = $e.Current.BoundingRectangle
      if ($r.Width -le 0 -and $r.Height -le 0) { continue }
      "{0}`t{1}`t{2}`t{3}`t{4}`t{5}" -f ($e.Current.Name -replace "`t", ' '), $e.Current.ControlType.ProgrammaticName, [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height | Add-Content $uia
    } catch { }
  }
  "uia elements: $($all.Count)" | Add-Content $log
} else {
  "no Start window found" | Add-Content $uia
  "no Start window found" | Add-Content $log
}
$wsh.SendKeys("{ESC}")
Start-Sleep -Seconds 1

Start-Process 'ms-settings:'
Start-Sleep -Seconds 6
Shot 'settings'
$wsh.SendKeys("^w")
Start-Sleep -Seconds 1

Start-Process 'explorer.exe'
Start-Sleep -Seconds 4
Shot 'explorer-home'

Start-Process 'explorer.exe' -ArgumentList 'C:\Windows\System32'
Start-Sleep -Seconds 4
Shot 'explorer-folder'

$apps = Join-Path $out 'packages'
New-Item -ItemType Directory -Force $apps | Out-Null
foreach ($n in @('Microsoft.Windows.StartMenuExperienceHost', 'MicrosoftWindows.Client.CBS', 'Microsoft.UI.Xaml.CBS', 'Microsoft.Windows.ShellExperienceHost')) {
  $p = Get-AppxPackage -Name $n -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($p -and (Test-Path $p.InstallLocation)) {
    $imgs = Get-ChildItem $p.InstallLocation -Recurse -File -Include *.png, *.jpg, *.svg, *.ico -ErrorAction SilentlyContinue | Where-Object { $_.Length -lt 4MB }
    $dest = Join-Path $apps $n
    foreach ($i in $imgs) {
      $t = Join-Path $dest $i.FullName.Substring($p.InstallLocation.Length).TrimStart('\')
      New-Item -ItemType Directory -Force -Path (Split-Path $t) | Out-Null
      Copy-Item $i.FullName $t -Force -ErrorAction SilentlyContinue
    }
    "package $n images: $($imgs.Count)" | Add-Content $log
  }
}

$zip = Join-Path $env:USERPROFILE 'Desktop\nizam-capture.zip'
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $out '*') -DestinationPath $zip -CompressionLevel Optimal
"zip: $zip ($([math]::Round((Get-Item $zip).Length/1MB,1)) MB)" | Add-Content $log
Write-Host ""
Write-Host "DONE - the zip is on the Desktop: nizam-capture.zip" -ForegroundColor Green
Write-Host ("size: {0} MB" -f [math]::Round((Get-Item $zip).Length/1MB, 1))
Write-Host ("screen: {0}x{1}, scale {2}%" -f $b.Width, $b.Height, [math]::Round($dpi/96*100))
Start-Process explorer.exe -ArgumentList "/select,`"$zip`""
