# Roda no GitHub Actions (Windows, como administrador): instala o monitor virtual com o mesmo
# instalador do app e usa o ajudante pra achar, ligar e desligar a tela virtual.
$ErrorActionPreference = 'Continue'
function N($m) { Write-Host "::notice::$m" }
$dir = Join-Path $env:RUNNER_TEMP 'vdd'
New-Item -ItemType Directory -Force $dir | Out-Null
$headers = @{ 'User-Agent' = 'sharevision-ci' }
if ($env:GH_TOKEN) { $headers.Authorization = "Bearer $env:GH_TOKEN" }
$rel = Invoke-RestMethod https://api.github.com/repos/VirtualDrivers/Virtual-Display-Driver/releases/latest -Headers $headers
$a = $rel.assets | Where-Object { $_.name -match 'x64.*driver.*only.*\.zip$' } | Select-Object -First 1
N ("pacote: " + $rel.tag_name + " " + $a.name)
Invoke-WebRequest $a.browser_download_url -OutFile "$dir\driver.zip"
$log = "$dir\instalar.log"
& powershell -NoProfile -ExecutionPolicy Bypass -File src/vdd/instalar.ps1 -Zip "$dir\driver.zip" -Xml src/vdd/vdd_settings.xml -Log $log
N ("instalar: " + ((Get-Content $log | Select-Object -Last 6) -join ' | '))
Start-Sleep 5
$dll = "$pwd\vendor\Nefarius.ViGEm.Client.dll"
$out = "VS", "D", "Q" | powershell -NoProfile -ExecutionPolicy Bypass -File src/helper.ps1 -Dll $dll
N ("ajudante: " + (($out | Where-Object { $_ -match '^(OUT|OEND|VDD|VOK|VERR|ERR)' }) -join ' | '))
$vdd = $out | Where-Object { $_ -like 'VDD \\*' } | Select-Object -First 1
if ($vdd) {
  $nome = $vdd.Split(' ')[1]
  $out2 = "VA $nome 1920 1080 60", "VS", "D", "VX $nome", "VS", "Q" | powershell -NoProfile -ExecutionPolicy Bypass -File src/helper.ps1 -Dll $dll
  N ("ligar/desligar: " + (($out2 | Where-Object { $_ -match '^(OUT|OEND|VDD|VOK|VERR|ERR)' }) -join ' | '))
} else { Write-Host "::warning::o ajudante não achou a tela virtual" }
