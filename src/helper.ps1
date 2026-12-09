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
#   K vk                           toca uma tecla (ex: 179 = play/pause)
# Respostas: "READY <status do controle>", "R i grande pequeno" (vibração pedida pelo jogo), "ERR ...".
param([string]$Dll = '', [switch]$Check)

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

    public static string PadStatus = "sem-dll";

#if VIGEM
    static ViGEmClient client;
    static IXbox360Controller[] pads = new IXbox360Controller[4];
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
        IXbox360Controller c = pads[i];
        if (c == null) {
            c = client.CreateXbox360Controller();
            c.AutoSubmitReport = false;
            int slot = i;
            c.FeedbackReceived += delegate (object s, Xbox360FeedbackReceivedEventArgs e) {
                Say("R " + slot + " " + e.LargeMotor + " " + e.SmallMotor);
            };
            c.Connect();
            pads[i] = c;
            Say("PAD+ " + i);
        }
        int b = int.Parse(p[2]);
        for (int k = 0; k < btns.Length; k++) c.SetButtonState(btns[k], (b & masks[k]) != 0);
        c.SetAxisValue(Xbox360Axis.LeftThumbX, short.Parse(p[3]));
        c.SetAxisValue(Xbox360Axis.LeftThumbY, short.Parse(p[4]));
        c.SetAxisValue(Xbox360Axis.RightThumbX, short.Parse(p[5]));
        c.SetAxisValue(Xbox360Axis.RightThumbY, short.Parse(p[6]));
        c.SetSliderValue(Xbox360Slider.LeftTrigger, byte.Parse(p[7]));
        c.SetSliderValue(Xbox360Slider.RightTrigger, byte.Parse(p[8]));
        c.SubmitReport();
    }

    static void PadOff(int i) {
        if (i < 0 || i > 3 || pads[i] == null) return;
        try { pads[i].Disconnect(); } catch { }
        pads[i] = null;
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
                    case "K": Key(ushort.Parse(p[1])); break;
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
[SvHelper]::Run()
