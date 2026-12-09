# Baixa (no GitHub Actions) as peças do controle virtual e põe em vendor/:
#   - Nefarius.ViGEm.Client.dll (biblioteca que conversa com o driver), do NuGet
#   - o instalador do driver ViGEmBus, das Releases do projeto
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force vendor | Out-Null

$versions = (Invoke-RestMethod https://api.nuget.org/v3-flatcontainer/nefarius.vigem.client/index.json).versions
$v = $versions | Where-Object { $_ -notmatch '-' } | Select-Object -Last 1
Write-Host "Nefarius.ViGEm.Client $v"
Invoke-WebRequest "https://api.nuget.org/v3-flatcontainer/nefarius.vigem.client/$v/nefarius.vigem.client.$v.nupkg" -OutFile vigem.zip
Expand-Archive vigem.zip -DestinationPath vigempkg -Force
$all = Get-ChildItem -Recurse vigempkg/lib -Filter Nefarius.ViGEm.Client.dll
$all | ForEach-Object { Write-Host "  tem: $($_.FullName)" }
# Prefere a versão pra .NET Framework (é o que o Windows PowerShell 5.1 usa); senão netstandard2.0.
$dll = $all | Where-Object { $_.Directory.Name -match '^net4' } | Select-Object -First 1
if (-not $dll) { $dll = $all | Where-Object { $_.Directory.Name -eq 'netstandard2.0' } | Select-Object -First 1 }
if (-not $dll) { throw 'Não achei uma DLL do ViGEm que o Windows PowerShell consiga usar.' }
Write-Host "usando: $($dll.FullName)"
Copy-Item $dll.FullName vendor/

$headers = @{ 'User-Agent' = 'sharevision-ci' }
if ($env:GH_TOKEN) { $headers.Authorization = "Bearer $env:GH_TOKEN" }
$rel = Invoke-RestMethod https://api.github.com/repos/nefarius/ViGEmBus/releases/latest -Headers $headers
$a = $rel.assets | Where-Object { $_.name -match '\.exe$' } | Select-Object -First 1
if (-not $a) { $a = $rel.assets | Where-Object { $_.name -match '\.msi$' } | Select-Object -First 1 }
if (-not $a) { throw 'Não achei o instalador do ViGEmBus.' }
Write-Host "ViGEmBus $($rel.tag_name): $($a.name)"
Invoke-WebRequest $a.browser_download_url -OutFile ('vendor/ViGEmBus_setup' + [IO.Path]::GetExtension($a.name))
Get-ChildItem vendor | ForEach-Object { Write-Host "vendor/$($_.Name) $($_.Length)" }
