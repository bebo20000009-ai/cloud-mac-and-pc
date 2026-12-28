param(
  [string]$ApiKey = 'jan-local-only',
  [string]$ModelUrl = 'https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
  [string]$ModelId = 'qwen3-4b-2507',
  [string]$ModelName = 'Qwen3 4B Instruct 2507'
)
$ErrorActionPreference = 'Continue'
$log = Join-Path $env:USERPROFILE 'jan-setup.log'
function Say($m) { $m | Out-String | Tee-Object -FilePath $log -Append | Write-Host }

$app = Join-Path $env:LOCALAPPDATA 'Programs\Jan\Jan-Desktop.exe'
$data = Join-Path $env:APPDATA 'Jan\data'

if (-not (Test-Path $app)) {
  Say 'installing Jan'
  $setup = Join-Path $env:TEMP 'Jan-setup.exe'
  try { Invoke-WebRequest -Uri 'https://github.com/janhq/jan/releases/download/v0.8.8/Jan_0.8.8_arm64-setup.exe' -OutFile $setup -UseBasicParsing -TimeoutSec 1800 } catch { Say ("jan download failed: " + $_.Exception.Message) }
  if (Test-Path $setup) {
    $p = Start-Process -FilePath $setup -ArgumentList '/S' -Wait -PassThru
    Say ("installer exit " + $p.ExitCode)
  }
}
if (-not (Test-Path $app)) { Say 'Jan is not installed; stopping'; exit 1 }

if (-not (Test-Path $data)) {
  Say 'first launch to create the data folder'
  Start-Process -FilePath $app
  Start-Sleep -Seconds 45
  Get-Process -Name 'Jan-Desktop' -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Seconds 5
}

$mdir = Join-Path $data "llamacpp\models\$ModelId"
if (-not (Test-Path (Join-Path $mdir 'model.gguf'))) {
  New-Item -ItemType Directory -Force -Path $mdir | Out-Null
  Say 'downloading the model'
  try { Invoke-WebRequest -Uri $ModelUrl -OutFile (Join-Path $mdir 'model.gguf') -UseBasicParsing -TimeoutSec 3600 } catch { Say ("model download failed: " + $_.Exception.Message) }
}
if (Test-Path (Join-Path $mdir 'model.gguf')) {
  $sz = (Get-Item (Join-Path $mdir 'model.gguf')).Length
  $yml = @("model_path: llamacpp/models/$ModelId/model.gguf", "name: $ModelName", "size_bytes: $sz") -join "`n"
  Set-Content -Path (Join-Path $mdir 'model.yml') -Value $yml -Encoding UTF8
  Say ("model in place: " + [math]::Round($sz/1MB,1) + ' MB')
}

$sf = Join-Path $data 'settings.json'
if (Test-Path $sf) { $store = Get-Content $sf -Raw | ConvertFrom-Json } else { $store = [pscustomobject]@{} }
$inner = ConvertTo-Json -Compress -Depth 8 @{ state = @{ enableOnStartup=$true; runInBackground=$true; defaultModelLocalApiServer=@{ model=$ModelId; provider='llamacpp' }; lastServerModels=@(); serverHost='127.0.0.1'; serverPort=1337; apiPrefix='/v1'; corsEnabled=$true; verboseLogs=$true; apiKey=$ApiKey; trustedHosts=@(); proxyTimeout=600; enableServerToolExecution=$false }; version=5 }
if ($store.PSObject.Properties.Name -contains 'setting-local-api-server') { $store.'setting-local-api-server' = $inner } else { $store | Add-Member -NotePropertyName 'setting-local-api-server' -NotePropertyValue $inner }
$store | ConvertTo-Json -Depth 8 | Set-Content -Path $sf -Encoding UTF8
Say 'api server settings seeded on 127.0.0.1:1337'

if (-not (Get-Process -Name 'Jan-Desktop' -ErrorAction SilentlyContinue)) {
  Start-Process -FilePath $app
  Say 'Jan started'
}
Say 'jan setup done'
