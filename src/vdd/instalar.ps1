# Instala o Virtual Display Driver (VirtualDrivers/Virtual-Display-Driver, MIT, assinado) pro modo
# "segundo monitor" do ShareVision. Roda como administrador (o Windows pergunta uma vez).
#   -Zip  pacote "Driver Only" baixado das Releases oficiais
#   -Xml  configuração padrão (se o pacote não trouxer uma)
#   -Log  arquivo onde este script conta o que aconteceu (o app lê depois)
param([string]$Zip, [string]$Xml, [string]$Log)
$ErrorActionPreference = 'Stop'
function L($m) { Add-Content -LiteralPath $Log -Value $m -Encoding UTF8 }

$cs = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class SvDev {
    [StructLayout(LayoutKind.Sequential)]
    public struct SP_DEVINFO_DATA { public int cbSize; public Guid ClassGuid; public int DevInst; public IntPtr Reserved; }

    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetupDiGetINFClass(string inf, out Guid g, StringBuilder cls, int size, IntPtr req);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern IntPtr SetupDiCreateDeviceInfoList(ref Guid g, IntPtr hwnd);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetupDiCreateDeviceInfo(IntPtr set, string name, ref Guid g, string desc, IntPtr hwnd, int flags, ref SP_DEVINFO_DATA d);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetupDiSetDeviceRegistryProperty(IntPtr set, ref SP_DEVINFO_DATA d, int prop, byte[] buf, int size);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern bool SetupDiCallClassInstaller(int fn, IntPtr set, ref SP_DEVINFO_DATA d);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
    [DllImport("newdev.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool UpdateDriverForPlugAndPlayDevices(IntPtr hwnd, string hwid, string inf, int flags, out bool reboot);

    // Cria o "aparelho" Root\MttVDD (é um monitor de mentira, não tem hardware pra ser achado) e
    // instala o driver nele. É o que o "devcon install" faz.
    public static string Criar(string inf, string hwid) {
        Guid g;
        StringBuilder cls = new StringBuilder(64);
        if (!SetupDiGetINFClass(inf, out g, cls, 64, IntPtr.Zero)) return "GetINFClass " + Marshal.GetLastWin32Error();
        IntPtr set = SetupDiCreateDeviceInfoList(ref g, IntPtr.Zero);
        if (set == new IntPtr(-1)) return "CreateDeviceInfoList " + Marshal.GetLastWin32Error();
        try {
            SP_DEVINFO_DATA d = new SP_DEVINFO_DATA();
            d.cbSize = Marshal.SizeOf(d);
            if (!SetupDiCreateDeviceInfo(set, cls.ToString(), ref g, null, IntPtr.Zero, 1, ref d)) return "CreateDeviceInfo " + Marshal.GetLastWin32Error();
            byte[] id = Encoding.Unicode.GetBytes(hwid + "\0\0");
            if (!SetupDiSetDeviceRegistryProperty(set, ref d, 1, id, id.Length)) return "SetHardwareID " + Marshal.GetLastWin32Error();
            if (!SetupDiCallClassInstaller(0x19, set, ref d)) return "RegisterDevice " + Marshal.GetLastWin32Error();
        } finally { SetupDiDestroyDeviceInfoList(set); }
        return Atualizar(inf, hwid);
    }

    public static string Atualizar(string inf, string hwid) {
        bool reboot;
        if (!UpdateDriverForPlugAndPlayDevices(IntPtr.Zero, hwid, inf, 1, out reboot)) return "UpdateDriver " + Marshal.GetLastWin32Error();
        return reboot ? "OK reiniciar" : "OK";
    }
}
'@

try {
    L 'começando'
    $tmp = Join-Path $env:TEMP ('sv-vdd-' + [guid]::NewGuid())
    Expand-Archive -LiteralPath $Zip -DestinationPath $tmp -Force
    $inf = Get-ChildItem $tmp -Recurse -Filter 'MttVDD.inf' | Select-Object -First 1
    if (-not $inf) { throw 'o pacote não tem o MttVDD.inf' }
    L ('driver: ' + $inf.FullName)

    # Configuração do driver (resoluções etc.). Os usuários do PC podem editar (o ShareVision não roda como admin).
    $cfg = 'C:\VirtualDisplayDriver'
    New-Item -ItemType Directory -Force $cfg | Out-Null
    if (-not (Test-Path "$cfg\vdd_settings.xml")) {
        $pk = Get-ChildItem $tmp -Recurse -Filter 'vdd_settings.xml' | Select-Object -First 1
        if ($pk) { Copy-Item $pk.FullName "$cfg\vdd_settings.xml" } else { Copy-Item -LiteralPath $Xml "$cfg\vdd_settings.xml" }
    }
    & icacls $cfg /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null

    # Confia no fabricante que assinou o driver: sem isso o Windows abre a janela "Deseja instalar este
    # software de dispositivo?" (e num instalador escondido ela pode nem aparecer na frente).
    $cat = Get-ChildItem $tmp -Recurse -Filter '*.cat' | Select-Object -First 1
    if ($cat) {
        $sig = Get-AuthenticodeSignature -LiteralPath $cat.FullName
        L ('assinatura: ' + $sig.Status + ' / ' + $(if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { 'sem certificado' }))
        if ($sig.SignerCertificate) {
            $st = New-Object System.Security.Cryptography.X509Certificates.X509Store('TrustedPublisher', 'LocalMachine')
            $st.Open('ReadWrite'); $st.Add($sig.SignerCertificate); $st.Close()
            L 'fabricante do driver marcado como confiável'
        }
    }

    & pnputil /add-driver $inf.FullName /install | ForEach-Object { L ('pnputil: ' + $_) }

    Add-Type -TypeDefinition $cs
    $existe = Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { $_.HardwareID -contains 'Root\MttVDD' }
    if ($existe) { L 'o aparelho já existia, atualizando o driver'; $r = [SvDev]::Atualizar($inf.FullName, 'Root\MttVDD') }
    else { $r = [SvDev]::Criar($inf.FullName, 'Root\MttVDD') }
    L ('resultado: ' + $r)
    if (-not $r.StartsWith('OK')) { throw $r }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    L 'FIM OK'
} catch {
    L ('FIM ERRO ' + $_.Exception.Message)
    exit 1
}
