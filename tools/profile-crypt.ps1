# Encrypt or decrypt a customer's browser profile with AES-256-GCM.
# The key comes from the dispatcher for one job (KITT_PROFILE_KEY), and is never stored
# next to the file. The file format is: "KP1" + 12-byte nonce + 16-byte tag + ciphertext.
param(
  [Parameter(Mandatory = $true)][ValidateSet('encrypt', 'decrypt')][string]$Mode,
  [Parameter(Mandatory = $true)][string]$In,
  [Parameter(Mandatory = $true)][string]$Out,
  [string]$KeyBase64 = $env:KITT_PROFILE_KEY
)
$ErrorActionPreference = 'Stop'

if (-not $KeyBase64) { throw 'no profile key: KITT_PROFILE_KEY is empty' }
$key = [Convert]::FromBase64String($KeyBase64)
if ($key.Length -ne 32) { throw 'the profile key must be 32 bytes' }

$magic = [Text.Encoding]::ASCII.GetBytes('KP1')
$aad = [Text.Encoding]::UTF8.GetBytes('kitt-profile-v1')

if ($Mode -eq 'encrypt') {
  $plain = [IO.File]::ReadAllBytes($In)
  [byte[]]$nonce = New-Object byte[] 12
  [Security.Cryptography.RandomNumberGenerator]::Fill($nonce)
  [byte[]]$tag = New-Object byte[] 16
  [byte[]]$ct = New-Object byte[] $plain.Length
  $aes = [Security.Cryptography.AesGcm]::new($key, 16)
  try { $aes.Encrypt($nonce, $plain, $ct, $tag, $aad) } finally { $aes.Dispose() }
  [byte[]]$outBytes = New-Object byte[] (31 + $ct.Length)
  [Array]::Copy($magic, 0, $outBytes, 0, 3)
  [Array]::Copy($nonce, 0, $outBytes, 3, 12)
  [Array]::Copy($tag, 0, $outBytes, 15, 16)
  [Array]::Copy($ct, 0, $outBytes, 31, $ct.Length)
  [IO.File]::WriteAllBytes($Out, $outBytes)
  Write-Host "encrypted $($plain.Length) bytes into $($outBytes.Length) bytes"
  exit 0
}

$all = [IO.File]::ReadAllBytes($In)
if ($all.Length -lt 32) { throw 'not a kitt profile file' }
for ($i = 0; $i -lt 3; $i++) { if ($all[$i] -ne $magic[$i]) { throw 'not a kitt profile file' } }
[byte[]]$nonce = $all[3..14]
[byte[]]$tag = $all[15..30]
[byte[]]$ct = $all[31..($all.Length - 1)]
[byte[]]$plain = New-Object byte[] $ct.Length
$aes = [Security.Cryptography.AesGcm]::new($key, 16)
try {
  $aes.Decrypt($nonce, $ct, $tag, $plain, $aad)
} catch {
  throw 'the profile could not be decrypted with this key (wrong key, or the file is damaged)'
} finally { $aes.Dispose() }
[IO.File]::WriteAllBytes($Out, $plain)
Write-Host "decrypted $($all.Length) bytes into $($plain.Length) bytes"
