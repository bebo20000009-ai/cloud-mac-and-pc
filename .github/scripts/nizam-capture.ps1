<#
  Nizam capture script - run INSIDE the interactive Windows session (RDP), not a service.
  Produces one zip with: real screenshots at the session resolution, the resource DLLs,
  the Start and Settings app packages, the fonts and the cursor set.
  Output: $env:TEMP\nizam-capture.zip
#>
$ErrorActionPreference = 'Continue'
$out = Join-Path $env:TEMP 'nizam-capture'
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory -Force $out | Out-Null
$log = Join-Path $out 'capture-log.txt'

function Say($m) { $m | Tee-Object -FilePath $log -Append }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
Say ("session resolution: {0}x{1}" -f $bounds.Width, $bounds.Height)

function Shot([string]$name) {
    Start-Sleep -Milliseconds 1200
    $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
    $bmp.Save((Join-Path $out "$name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    Say "shot $name"
}

$wsh = New-Object -ComObject WScript.Shell

# 1. desktop with nothing open
$wsh.SendKeys("^+{ESC}")            # nothing harmful; makes sure focus is on the desktop
Start-Sleep -Milliseconds 600
Shot 'desktop'

# 2. Start menu open
$wsh.SendKeys("^{ESC}")
Start-Sleep -Milliseconds 1500
Shot 'start'

# 3. Settings, System page
Start-Process 'ms-settings:'
Start-Sleep -Seconds 6
Shot 'settings-system'
$wsh.SendKeys("^w"); Start-Sleep -Milliseconds 800

# 4. File Explorer, Home
Start-Process 'explorer.exe'
Start-Sleep -Seconds 4
Shot 'explorer-home'

# 5. Explorer with a folder open (real file list, real sizes and dates)
Start-Process 'explorer.exe' -ArgumentList 'C:\Windows\System32'
Start-Sleep -Seconds 4
Shot 'explorer-folder'

# ---- real assets ----
$dll = Join-Path $out 'dll'; New-Item -ItemType Directory -Force $dll | Out-Null
foreach ($f in @(
    'C:\Windows\System32\imageres.dll',
    'C:\Windows\System32\shell32.dll',
    'C:\Windows\explorer.exe',
    'C:\Windows\System32\StartDocked.dll',
    'C:\Windows\System32\themecpl.dll',
    'C:\Windows\System32\AccessibilityCpl.dll',
    'C:\Windows\System32\ddores.dll'
)) { if (Test-Path $f) { Copy-Item $f $dll -Force; Say "copied $f" } else { Say "MISSING $f" } }

$fonts = Join-Path $out 'fonts'; New-Item -ItemType Directory -Force $fonts | Out-Null
Get-ChildItem 'C:\Windows\Fonts' -Include 'segoe*.ttf','seguisb*.ttf','seguisym.ttf','segmdl2.ttf' -File |
    ForEach-Object { Copy-Item $_.FullName $fonts -Force; Say ("font " + $_.Name) }

$curs = Join-Path $out 'cursors'; New-Item -ItemType Directory -Force $curs | Out-Null
Copy-Item 'C:\Windows\Cursors\*' $curs -Recurse -Force
Say ("cursor files: " + (Get-ChildItem $curs -Recurse -File).Count)

# the two app packages that carry the Start menu and Settings artwork and XAML
$apps = Join-Path $out 'apps'; New-Item -ItemType Directory -Force $apps | Out-Null
foreach ($n in @('Microsoft.Windows.StartMenuExperienceHost','Microsoft.Windows.SecureAssessmentBrowser','MicrosoftWindows.Client.CBS','Microsoft.UI.Xaml.CBS')) {
    $p = Get-AppxPackage -Name $n -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($p) {
        Say ("package {0} -> {1}" -f $n, $p.InstallLocation)
        if (Test-Path $p.InstallLocation) { Copy-Item $p.InstallLocation (Join-Path $apps $n) -Recurse -Force }
    } else { Say "package not found: $n" }
}
# Settings itself (ImmersiveControlPanel) lives under Windows\ImmersiveControlPanel
if (Test-Path 'C:\Windows\ImmersiveControlPanel') {
    Copy-Item 'C:\Windows\ImmersiveControlPanel' (Join-Path $apps 'ImmersiveControlPanel') -Recurse -Force
    Say 'copied C:\Windows\ImmersiveControlPanel'
}

# display metrics that decide the pixel numbers
$gfx = Get-CimInstance Win32_VideoController | Select-Object -First 1
Say ("display: {0} at {1}x{2}" -f $gfx.Name, $gfx.CurrentHorizontalResolution, $gfx.CurrentVerticalResolution)
Say ("scale: " + (Get-ItemProperty 'HKCU:\Control Panel\Desktop\WindowMetrics' -Name AppliedDPI -ErrorAction SilentlyContinue).AppliedDPI)
Say ("theme: " + (Get-ItemProperty 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Themes\Personalize' -ErrorAction SilentlyContinue | Out-String))
Say ("build: " + (Get-ComputerInfo -Property OsBuildNumber,OsVersion | Out-String))

$zip = Join-Path $env:TEMP 'nizam-capture.zip'
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $out '*') -DestinationPath $zip -CompressionLevel Optimal
Say ("zip: {0} ({1:N0} bytes)" -f $zip, (Get-Item $zip).Length)
Write-Output $zip
