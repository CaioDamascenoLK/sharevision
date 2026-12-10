# Ajudante do ShareVision no Windows.
# Recebe comandos pela entrada padrão (uma linha por comando) e:
#   - cria controles de Xbox virtuais (ViGEmBus) com o que chega dos controles pareados na TV
#   - mexe o mouse e clica com o controle remoto da TV
# Comandos:
#   P i botoes lx ly rx ry lt rt   estado do controle i (0..3)
#   X i                            desliga o controle virtual i
#   M dx dy                        move o mouse
#   B l|r|m 1|0                    aperta/solta botão do mouse
#   W delta                        rodinha
#   H delta                        rodinha de lado
#   K vk                           toca uma tecla (ex: 179 = play/pause)
#   D                              lista as telas como a placa de vídeo vê (OUT adaptador saída nome x1 y1 x2 y2 ... OEND)
#   VS                             acha a tela virtual (VDD nome ligada largura altura x y | VDD nenhum)
#   VA nome largura altura hz      liga a tela virtual à direita das outras (VOK | VERR código)
#   VX nome                        desliga a tela virtual (VOK | VERR código)
# Respostas: "READY <status do controle>", "R i grande pequeno" (vibração pedida pelo jogo), "ERR ...".
param([string]$Dll = '', [switch]$Check, [switch]$Telas)

[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$src = @'
using System;
using System.Runtime.InteropServices;
#if VIGEM
using Nefarius.ViGEm.Client;
using Nefarius.ViGEm.Client.Targets;
using Nefarius.ViGEm.Client.Targets.Xbox360;
#endif

public static class SvHelper {
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)]
    struct INPUTU { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public INPUTU u; }
    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint n, INPUT[] inputs, int size);

    // Windows 11 deixa "econômico" (EcoQoS) e ignora o pedido de timer preciso de todo processo
    // cuja janela está minimizada. Pra transmissão isso vira som picotado e vídeo pior.
    [StructLayout(LayoutKind.Sequential)]
    struct PPT { public uint Version; public uint ControlMask; public uint StateMask; }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint acc, bool inh, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetProcessInformation(IntPtr h, int cls, ref PPT info, int size);
    [DllImport("kernel32.dll")]
    static extern bool SetPriorityClass(IntPtr h, uint cls);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);
    static void SemEconomia(string[] p, bool alta) {
        int ok = 0;
        for (int i = 1; i < p.Length; i++) {
            int pid; if (!int.TryParse(p[i], out pid)) continue;
            IntPtr h = OpenProcess(0x0200, false, pid); // PROCESS_SET_INFORMATION
            if (h == IntPtr.Zero) continue;
            PPT t = new PPT(); t.Version = 1; t.ControlMask = 0x1 | 0x4; t.StateMask = 0; // velocidade + timer: nunca economizar
            if (SetProcessInformation(h, 4, ref t, Marshal.SizeOf(typeof(PPT)))) ok++;
            if (alta) SetPriorityClass(h, 0x8000); // ABOVE_NORMAL
            CloseHandle(h);
        }
        Say("PTOK " + ok);
    }

    static readonly object outLock = new object();
    static void Say(string s) { lock (outLock) { Console.Out.WriteLine(s); Console.Out.Flush(); } }

    static void Mouse(int dx, int dy, uint data, uint flags) {
        INPUT[] a = new INPUT[1];
        a[0].type = 0;
        a[0].u.mi.dx = dx; a[0].u.mi.dy = dy; a[0].u.mi.mouseData = data; a[0].u.mi.dwFlags = flags;
        SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
    }

    static void Key(ushort vk) {
        INPUT[] a = new INPUT[2];
        a[0].type = 1; a[0].u.ki.wVk = vk;
        a[1].type = 1; a[1].u.ki.wVk = vk; a[1].u.ki.dwFlags = 2;
        SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
    }

    static void Btn(string b, bool down) {
        uint f;
        if (b == "r") f = down ? 0x0008u : 0x0010u;
        else if (b == "m") f = down ? 0x0020u : 0x0040u;
        else f = down ? 0x0002u : 0x0004u;
        Mouse(0, 0, 0, f);
    }

    // ================= telas =================
    // Ordem das telas como a placa de vídeo vê (é a ordem que o FFmpeg usa no ddagrab).
    [ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDXGIFactory1 {
        void _SetPrivateData(); void _SetPrivateDataInterface(); void _GetPrivateData(); void _GetParent();
        [PreserveSig] int EnumAdapters(uint i, out IntPtr a);
        void _MakeWindowAssociation(); void _GetWindowAssociation(); void _CreateSwapChain(); void _CreateSoftwareAdapter();
        [PreserveSig] int EnumAdapters1(uint i, [MarshalAs(UnmanagedType.Interface)] out IDXGIAdapter1 a);
    }
    [ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDXGIAdapter1 {
        void _SetPrivateData(); void _SetPrivateDataInterface(); void _GetPrivateData(); void _GetParent();
        [PreserveSig] int EnumOutputs(uint i, [MarshalAs(UnmanagedType.Interface)] out IDXGIOutput o);
    }
    [ComImport, Guid("ae02eedb-c735-4690-8d52-5a8dc20213aa"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDXGIOutput {
        void _SetPrivateData(); void _SetPrivateDataInterface(); void _GetPrivateData(); void _GetParent();
        [PreserveSig] int GetDesc(out DXGI_OUTPUT_DESC d);
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DXGI_OUTPUT_DESC {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        public int Left, Top, Right, Bottom;
        public int AttachedToDesktop; public int Rotation; public IntPtr Monitor;
    }
    [DllImport("dxgi.dll")]
    static extern int CreateDXGIFactory1([In] ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IDXGIFactory1 f);

    static void Telas() {
        try {
            Guid g = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
            IDXGIFactory1 f;
            if (CreateDXGIFactory1(ref g, out f) == 0) {
                for (uint a = 0; a < 16; a++) {
                    IDXGIAdapter1 ad;
                    if (f.EnumAdapters1(a, out ad) != 0) break;
                    for (uint o = 0; o < 16; o++) {
                        IDXGIOutput op;
                        if (ad.EnumOutputs(o, out op) != 0) break;
                        DXGI_OUTPUT_DESC d;
                        if (op.GetDesc(out d) == 0)
                            Say("OUT " + a + " " + o + " " + d.DeviceName + " " + d.Left + " " + d.Top + " " + d.Right + " " + d.Bottom);
                        Marshal.ReleaseComObject(op);
                    }
                    Marshal.ReleaseComObject(ad);
                }
                Marshal.ReleaseComObject(f);
            }
        } catch (Exception e) { Say("ERR telas: " + e.Message); }
        Say("OEND");
    }

    // ================= monitor virtual =================
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DISPLAY_DEVICE {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public int StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DEVMODE {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
        public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra; public int dmFields;
        public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;
        public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
        public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight; public int dmDisplayFlags; public int dmDisplayFrequency;
        public int dmICMMethod; public int dmICMIntent; public int dmMediaType; public int dmDitherType; public int dmReserved1; public int dmReserved2; public int dmPanningWidth; public int dmPanningHeight;
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool EnumDisplayDevices(string dev, uint i, ref DISPLAY_DEVICE dd, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool EnumDisplaySettings(string dev, int mode, ref DEVMODE dm);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int ChangeDisplaySettingsEx(string dev, ref DEVMODE dm, IntPtr hwnd, uint flags, IntPtr lparam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int ChangeDisplaySettingsEx(string dev, IntPtr dm, IntPtr hwnd, uint flags, IntPtr lparam);

    const int DM_POSITION = 0x20, DM_PELSWIDTH = 0x80000, DM_PELSHEIGHT = 0x100000, DM_DISPLAYFREQUENCY = 0x400000;
    const uint CDS_UPDATEREGISTRY = 1, CDS_NORESET = 0x10000000;

    static DEVMODE NovoModo() { DEVMODE dm = new DEVMODE(); dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE)); return dm; }

    // Acha a tela do Virtual Display Driver: "VDD \\.\DISPLAYn ligado largura altura x y" ou "VDD nenhum".
    static void Virtual() {
        DISPLAY_DEVICE d = new DISPLAY_DEVICE(); d.cb = Marshal.SizeOf(d);
        for (uint i = 0; EnumDisplayDevices(null, i, ref d, 0); i++) {
            string s = (d.DeviceString + " " + d.DeviceID).ToLowerInvariant();
            if (s.Contains("mttvdd") || s.Contains("virtual display driver") || s.Contains("vdd by mtt")) {
                bool ligado = (d.StateFlags & 1) != 0;
                DEVMODE dm = NovoModo();
                if (ligado && EnumDisplaySettings(d.DeviceName, -1, ref dm))
                    Say("VDD " + d.DeviceName + " 1 " + dm.dmPelsWidth + " " + dm.dmPelsHeight + " " + dm.dmPositionX + " " + dm.dmPositionY);
                else Say("VDD " + d.DeviceName + " 0 0 0 0 0");
                return;
            }
            d.cb = Marshal.SizeOf(d);
        }
        Say("VDD nenhum");
    }

    // Liga a tela virtual na resolução pedida, à direita de todas as outras.
    static void Ligar(string nome, int w, int h, int hz) {
        int direita = 0;
        DISPLAY_DEVICE d = new DISPLAY_DEVICE(); d.cb = Marshal.SizeOf(d);
        for (uint i = 0; EnumDisplayDevices(null, i, ref d, 0); i++) {
            if ((d.StateFlags & 1) != 0 && d.DeviceName != nome) {
                DEVMODE m = NovoModo();
                if (EnumDisplaySettings(d.DeviceName, -1, ref m)) direita = Math.Max(direita, m.dmPositionX + m.dmPelsWidth);
            }
            d.cb = Marshal.SizeOf(d);
        }
        int[][] tentativas = new int[][] { new int[] { w, h, hz }, new int[] { w, h, 0 }, new int[] { 1920, 1080, 60 }, new int[] { 1920, 1080, 0 } };
        int r = -99;
        foreach (int[] t in tentativas) {
            DEVMODE dm = NovoModo();
            dm.dmFields = DM_POSITION | DM_PELSWIDTH | DM_PELSHEIGHT | (t[2] > 0 ? DM_DISPLAYFREQUENCY : 0);
            dm.dmPositionX = direita; dm.dmPositionY = 0;
            dm.dmPelsWidth = t[0]; dm.dmPelsHeight = t[1]; dm.dmDisplayFrequency = t[2];
            r = ChangeDisplaySettingsEx(nome, ref dm, IntPtr.Zero, CDS_UPDATEREGISTRY | CDS_NORESET, IntPtr.Zero);
            if (r == 0) { r = ChangeDisplaySettingsEx(null, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero); if (r == 0) { Say("VOK " + t[0] + " " + t[1]); return; } }
        }
        Say("VERR " + r);
    }

    // Desliga a tela virtual (as janelas voltam pros monitores de verdade).
    static void Desligar(string nome) {
        DEVMODE dm = NovoModo();
        dm.dmFields = DM_POSITION | DM_PELSWIDTH | DM_PELSHEIGHT;
        int r = ChangeDisplaySettingsEx(nome, ref dm, IntPtr.Zero, CDS_UPDATEREGISTRY | CDS_NORESET, IntPtr.Zero);
        if (r == 0) r = ChangeDisplaySettingsEx(null, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero);
        Say(r == 0 ? "VOK" : "VERR " + r);
    }

    public static string PadStatus = "sem-dll";

#if VIGEM
    static ViGEmClient client;
    static IXbox360Controller[] pads = new IXbox360Controller[4];
    static readonly bool[] reportedInput = new bool[4];
    static readonly DateTime[] retryPadAfter = new DateTime[4];
    static Xbox360Button[] btns;
    static readonly int[] masks = { 0x0001, 0x0002, 0x0004, 0x0008, 0x0010, 0x0020, 0x0040, 0x0080, 0x0100, 0x0200, 0x0400, 0x1000, 0x2000, 0x4000, 0x8000 };

    static void InitPads() {
        try {
            client = new ViGEmClient();
            btns = new Xbox360Button[] {
                Xbox360Button.Up, Xbox360Button.Down, Xbox360Button.Left, Xbox360Button.Right,
                Xbox360Button.Start, Xbox360Button.Back, Xbox360Button.LeftThumb, Xbox360Button.RightThumb,
                Xbox360Button.LeftShoulder, Xbox360Button.RightShoulder, Xbox360Button.Guide,
                Xbox360Button.A, Xbox360Button.B, Xbox360Button.X, Xbox360Button.Y
            };
            PadStatus = "ok";
        } catch (Exception e) {
            PadStatus = "sem-driver " + e.GetType().Name;
        }
    }

    static void Pad(string[] p) {
        int i = int.Parse(p[1]);
        if (client == null || i < 0 || i > 3) return;
        if (DateTime.UtcNow < retryPadAfter[i]) return;
        int b = int.Parse(p[2]);
        short lx = short.Parse(p[3]), ly = short.Parse(p[4]), rx = short.Parse(p[5]), ry = short.Parse(p[6]);
        byte lt = byte.Parse(p[7]), rt = byte.Parse(p[8]);
        bool hasInput = b != 0 || lx != 0 || ly != 0 || rx != 0 || ry != 0 || lt != 0 || rt != 0;
        IXbox360Controller c = pads[i];
        string etapa = "enviar comando";
        try {
            if (c == null) {
                if (!hasInput) return;
                etapa = "conectar controle virtual";
                c = client.CreateXbox360Controller();
                c.AutoSubmitReport = false;
                int slot = i;
                c.FeedbackReceived += delegate (object s, Xbox360FeedbackReceivedEventArgs e) {
                    Say("R " + slot + " " + e.LargeMotor + " " + e.SmallMotor);
                };
                c.Connect();
                pads[i] = c;
                Say("PAD+ " + i);
                etapa = "enviar comando";
            }
            for (int k = 0; k < btns.Length; k++) c.SetButtonState(btns[k], (b & masks[k]) != 0);
            c.SetAxisValue(Xbox360Axis.LeftThumbX, lx);
            c.SetAxisValue(Xbox360Axis.LeftThumbY, ly);
            c.SetAxisValue(Xbox360Axis.RightThumbX, rx);
            c.SetAxisValue(Xbox360Axis.RightThumbY, ry);
            c.SetSliderValue(Xbox360Slider.LeftTrigger, lt);
            c.SetSliderValue(Xbox360Slider.RightTrigger, rt);
            c.SubmitReport();
            if (!reportedInput[i] && hasInput) {
                reportedInput[i] = true;
                Say("PADINPUT " + i);
            }
        } catch (Exception e) {
            Say("ERR controle virtual " + (i + 1) + " ao " + etapa + ": " + e.GetType().Name + " 0x" + e.HResult.ToString("X8") + " (" + e.Message + ")");
            bool estavaLigado = pads[i] != null;
            ReleasePad(c);
            pads[i] = null;
            reportedInput[i] = false;
            retryPadAfter[i] = DateTime.UtcNow.AddSeconds(1);
            if (estavaLigado) Say("PAD- " + i);
        }
    }

    static void ReleasePad(IXbox360Controller c) {
        if (c == null) return;
        try { c.Disconnect(); } catch { }
        IDisposable handle = c as IDisposable;
        if (handle != null) handle.Dispose();
    }

    static void PadOff(int i) {
        if (i < 0 || i > 3) return;
        retryPadAfter[i] = DateTime.MinValue;
        if (pads[i] == null) return;
        ReleasePad(pads[i]);
        pads[i] = null;
        reportedInput[i] = false;
        Say("PAD- " + i);
    }
#else
    static void InitPads() { }
    static void Pad(string[] p) { }
    static void PadOff(int i) { }
#endif

    public static void Run() {
        InitPads();
        Say("READY " + PadStatus);
        string l;
        while ((l = Console.In.ReadLine()) != null) {
            try {
                string[] p = l.Split(' ');
                switch (p[0]) {
                    case "P": Pad(p); break;
                    case "X": PadOff(int.Parse(p[1])); break;
                    case "M": Mouse(int.Parse(p[1]), int.Parse(p[2]), 0, 0x0001); break;
                    case "B": Btn(p[1], p[2] == "1"); break;
                    case "W": Mouse(0, 0, (uint)int.Parse(p[1]), 0x0800); break;
                    case "H": Mouse(0, 0, (uint)int.Parse(p[1]), 0x1000); break;
                    case "K": Key(ushort.Parse(p[1])); break;
                    case "D": Telas(); break;
                    case "VS": Virtual(); break;
                    case "VA": Ligar(p[1], int.Parse(p[2]), int.Parse(p[3]), int.Parse(p[4])); break;
                    case "VX": Desligar(p[1]); break;
                    case "PT": SemEconomia(p, false); break;
                    case "PA": SemEconomia(p, true); break;
                    case "Q": return;
                }
            } catch (Exception e) {
                Say("ERR " + e.Message);
            }
        }
    }
}
'@

$vigem = $false
if ($Dll -and (Test-Path $Dll)) {
    try {
        Add-Type -Path $Dll
        $cp = New-Object System.CodeDom.Compiler.CompilerParameters
        [void]$cp.ReferencedAssemblies.Add('System.dll')
        [void]$cp.ReferencedAssemblies.Add($Dll)
        # Se a DLL for netstandard2.0, o compilador precisa da "fachada" netstandard.dll do .NET 4.7.1+.
        try {
            $ns = [Reflection.Assembly]::Load('netstandard, Version=2.0.0.0, Culture=neutral, PublicKeyToken=cc7b13ffcd2ddd51')
            [void]$cp.ReferencedAssemblies.Add($ns.Location)
        } catch { }
        $cp.CompilerOptions = '/define:VIGEM'
        Add-Type -TypeDefinition $src -CompilerParameters $cp -ErrorAction Stop
        $vigem = $true
    } catch {
        [Console]::Out.WriteLine('VIGEMERR ' + ($_.Exception.Message -replace '\s+', ' '))
    }
}
if (-not $vigem) { Add-Type -TypeDefinition $src }

if ($Check) {
    [Console]::Out.WriteLine('CHECK vigem=' + $vigem)
    exit 0
}
if ($Telas) {
    # (teste do CI) lista as telas e a tela virtual e sai
    $m = [SvHelper].GetMethod('Telas', [Reflection.BindingFlags]'NonPublic,Static'); $m.Invoke($null, $null)
    $m = [SvHelper].GetMethod('Virtual', [Reflection.BindingFlags]'NonPublic,Static'); $m.Invoke($null, $null)
    exit 0
}
[SvHelper]::Run()
