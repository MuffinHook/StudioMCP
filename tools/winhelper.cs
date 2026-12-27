/*
    winhelper - the bits of StudioMCP that need win32
    server.js compiles this once with the csc.exe that ships with windows, no sdk needed.

    winhelper list                                   -> pid<TAB>hwnd<TAB>title for every studio window
    winhelper shot <hwnd> <out.png> <scale> [vw vh]  -> window capture, cropped to the viewport child when vw/vh given
    winhelper burst <hwnd> <out.png> <count> <ms> <scale> <cols> [vw vh] -> contact sheet of frames
    winhelper rect <hwnd> <vw> <vh>                  -> screen rect of the viewport child
    winhelper key <hwnd> <key> <holdMs>              -> posted key, no focus needed. holdMs -1 = down only, -2 = up only
    winhelper mouse <hwnd> <left|right> <holdMs>     -> posted button at wherever roblox thinks the mouse is (locked fps mouse)
    winhelper click <hwnd> <x> <y> <left|right> [vw vh] -> real click at viewport x,y. borrows focus + cursor for ~150ms
    winhelper keys <hwnd> <combo>                    -> e.g. ctrl+s, focuses the window, presses, hands focus back
    winhelper mute <on|off|state> <pid,pid>          -> volume-mixer mute per process, prints pid<TAB>0|1

    things learned the hard way (studio 0.748):
    - roblox reads the scan code out of lParam, not the vk. post a wrong scan and it sees a different key.
    - posted keys land even when studio is minimised. posted mouse buttons land too, but the position
      comes from the real cursor, so aiming a click at a gui needs the real cursor (click).
    - PrintWindow needs PW_RENDERFULLCONTENT or the d3d viewport comes out black.
*/
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class WinHelper
{
    delegate bool EnumProc(IntPtr h, IntPtr l);
    struct RECT { public int L, T, R, B; }
    struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public MOUSEINPUT mi; }

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    const uint PW_RENDERFULLCONTENT = 2;
    const int SW_SHOWNOACTIVATE = 4;
    const int SW_SHOWMINNOACTIVE = 7;
    const int SW_RESTORE = 9;
    const uint KEYUP = 2;
    const uint WM_KEYDOWN = 0x100, WM_KEYUP = 0x101;
    const uint WM_LBUTTONDOWN = 0x201, WM_LBUTTONUP = 0x202, WM_RBUTTONDOWN = 0x204, WM_RBUTTONUP = 0x205;
    const uint MOUSE_LDOWN = 0x2, MOUSE_LUP = 0x4, MOUSE_RDOWN = 0x8, MOUSE_RUP = 0x10;

    static readonly Dictionary<string, int> named = new Dictionary<string, int>
    {
        {"ctrl", 0x11}, {"shift", 0x10}, {"alt", 0x12}, {"enter", 0x0D}, {"return", 0x0D}, {"esc", 0x1B}, {"escape", 0x1B},
        {"space", 0x20}, {"tab", 0x09}, {"backspace", 0x08}, {"delete", 0x2E}, {"up", 0x26}, {"down", 0x28},
        {"left", 0x25}, {"right", 0x27}, {"leftshift", 0xA0}, {"leftcontrol", 0xA2}, {"capslock", 0x14},
        {"f1", 0x70}, {"f2", 0x71}, {"f3", 0x72}, {"f4", 0x73}, {"f5", 0x74}, {"f6", 0x75}, {"f7", 0x76},
        {"f8", 0x77}, {"f9", 0x78}, {"f10", 0x79}, {"f11", 0x7A}, {"f12", 0x7B}, {"backquote", 0xC0}, {"slash", 0xBF},
        {"minus", 0xBD}, {"equals", 0xBB}, {"comma", 0xBC}, {"period", 0xBE}, {"semicolon", 0xBA},
    };
    static readonly HashSet<int> extended = new HashSet<int> { 0x25, 0x26, 0x27, 0x28, 0x2E };

    static int Main(string[] args)
    {
        SetProcessDPIAware();
        if (args.Length == 0) { Console.Error.WriteLine("usage: list | shot | burst | rect | key | mouse | click | keys"); return 1; }
        try
        {
            switch (args[0])
            {
                case "list": return List();
                case "shot": return Shot(H(args[1]), args[2], double.Parse(args[3]), Opt(args, 4), Opt(args, 5), Opt(args, 6), Opt(args, 7), Opt(args, 8), Opt(args, 9));
                case "burst": return Burst(H(args[1]), args[2], int.Parse(args[3]), int.Parse(args[4]), double.Parse(args[5]), int.Parse(args[6]), Opt(args, 7), Opt(args, 8));
                case "rect": return PrintRect(H(args[1]), int.Parse(args[2]), int.Parse(args[3]));
                case "key": return Key(ViewportHwnd(H(args[1]), Opt(args, 4), Opt(args, 5)), args[2], int.Parse(args[3]));
                case "mouse": return Mouse(ViewportHwnd(H(args[1]), Opt(args, 4), Opt(args, 5)), args[2], int.Parse(args[3]));
                case "click": return Click(H(args[1]), int.Parse(args[2]), int.Parse(args[3]), args[4], Opt(args, 5), Opt(args, 6));
                case "keys": return Keys(H(args[1]), args[2]);
                case "launch": return Launch(args);
                case "settle": return Settle(H(args[1]));
                case "mute": return OnSta(() => Mute(args[1], args[2]));
            }
        }
        catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
        Console.Error.WriteLine("unknown command " + args[0]);
        return 1;
    }

    static IntPtr H(string s) { return new IntPtr(long.Parse(s)); }
    static int Opt(string[] a, int i) { return a.Length > i ? int.Parse(a[i]) : 0; }

    static int List()
    {
        // grab studio pids once, looking up the process per window is what made this slow
        var studios = new HashSet<uint>();
        foreach (var p in Process.GetProcessesByName("RobloxStudioBeta")) studios.Add((uint)p.Id);

        EnumWindows((h, l) =>
        {
            if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true; // 4 = GW_OWNER, skip popups
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (!studios.Contains(pid)) return true;
            var sb = new StringBuilder(512);
            GetWindowText(h, sb, 512);
            if (sb.Length == 0) return true;
            Console.WriteLine(pid + "\t" + h.ToInt64() + "\t" + sb);
            return true;
        }, IntPtr.Zero);
        return 0;
    }

    // the 3d viewport is its own child window sized exactly to camera.ViewportSize, deepest match wins
    static bool FindViewport(IntPtr top, int vw, int vh, out RECT found)
    {
        RECT best = new RECT();
        bool hit = false;
        EnumChildWindows(top, (c, l) =>
        {
            if (!IsWindowVisible(c)) return true;
            RECT r;
            GetWindowRect(c, out r);
            if (Math.Abs((r.R - r.L) - vw) <= 2 && Math.Abs((r.B - r.T) - vh) <= 2) { best = r; hit = true; }
            return true;
        }, IntPtr.Zero);
        found = best;
        return hit;
    }

    // same search, but the child window itself: posted input has to land on the viewport, the top window ignores it
    static IntPtr ViewportHwnd(IntPtr top, int vw, int vh)
    {
        IntPtr best = top;
        if (vw <= 0) return best;
        EnumChildWindows(top, (c, l) =>
        {
            if (!IsWindowVisible(c)) return true;
            RECT r;
            GetWindowRect(c, out r);
            if (Math.Abs((r.R - r.L) - vw) <= 2 && Math.Abs((r.B - r.T) - vh) <= 2) best = c;
            return true;
        }, IntPtr.Zero);
        return best;
    }

    // returns a bitmap of the window (or just its viewport). caller disposes.
    static Bitmap Grab(IntPtr h, int vw, int vh, out string note)
    {
        note = "";
        RECT r;
        GetWindowRect(h, out r);
        int w = r.R - r.L, hgt = r.B - r.T;
        if (w <= 0 || hgt <= 0) throw new Exception("window has no size");

        var full = new Bitmap(w, hgt, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(full))
        {
            IntPtr hdc = g.GetHdc();
            bool ok = PrintWindow(h, hdc, PW_RENDERFULLCONTENT);
            g.ReleaseHdc(hdc);
            if (!ok) { full.Dispose(); throw new Exception("PrintWindow failed"); }
        }
        if (vw <= 0) return full;

        RECT v;
        if (!FindViewport(h, vw, vh, out v)) { note = "viewport not found, whole window"; return full; }
        var crop = new Rectangle(v.L - r.L, v.T - r.T, v.R - v.L, v.B - v.T);
        crop.Intersect(new Rectangle(0, 0, w, hgt));
        var cut = full.Clone(crop, full.PixelFormat);
        full.Dispose();
        return cut;
    }

    // .jpg = jpeg at 82 quality (way smaller than png for 3d scenes), anything else png
    static void SaveImage(Bitmap img, string outPath)
    {
        if (!outPath.EndsWith(".jpg", StringComparison.OrdinalIgnoreCase)) { img.Save(outPath, ImageFormat.Png); return; }
        ImageCodecInfo jpeg = null;
        foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpeg = c;
        var ps = new EncoderParameters(1);
        ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 82L);
        img.Save(outPath, jpeg, ps);
    }

    static Bitmap Scale(Bitmap src, double scale)
    {
        if (scale >= 0.999) return src;
        int nw = Math.Max(1, (int)Math.Round(src.Width * scale)), nh = Math.Max(1, (int)Math.Round(src.Height * scale));
        var dst = new Bitmap(nw, nh);
        using (var g = Graphics.FromImage(dst))
        {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.DrawImage(src, 0, 0, nw, nh);
        }
        src.Dispose();
        return dst;
    }

    static bool Unminimise(IntPtr h)
    {
        if (!IsIconic(h)) return false;
        ShowWindow(h, SW_SHOWNOACTIVATE);
        Thread.Sleep(500); // give it a moment to lay out and render a frame
        return true;
    }

    // cw > 0 crops (cx, cy, cw, ch in viewport pixels) before scaling, so a zoomed region stays sharp
    static int Shot(IntPtr h, string outPath, double scale, int vw, int vh, int cx, int cy, int cw, int ch)
    {
        bool wasMin = Unminimise(h);
        string note;
        Bitmap img;
        try { img = Grab(h, vw, vh, out note); }
        finally { if (wasMin) ShowWindow(h, SW_SHOWMINNOACTIVE); }
        if (cw > 0 && ch > 0)
        {
            var r = Rectangle.Intersect(new Rectangle(cx, cy, cw, ch), new Rectangle(0, 0, img.Width, img.Height));
            var cropped = img.Clone(r, img.PixelFormat);
            img.Dispose();
            img = cropped;
        }
        img = Scale(img, scale);
        SaveImage(img, outPath);
        Console.WriteLine(img.Width + "x" + img.Height + (note.Length > 0 ? " (" + note + ")" : ""));
        img.Dispose();
        return 0;
    }

    static int Burst(IntPtr h, string outPath, int count, int intervalMs, double scale, int cols, int vw, int vh)
    {
        bool wasMin = Unminimise(h);
        var frames = new List<Bitmap>();
        var times = new List<long>();
        var clock = Stopwatch.StartNew();
        try
        {
            for (int i = 0; i < count; i++)
            {
                long due = (long)i * intervalMs;
                long wait = due - clock.ElapsedMilliseconds;
                if (wait > 0) Thread.Sleep((int)wait);
                times.Add(clock.ElapsedMilliseconds);
                string note;
                frames.Add(Scale(Grab(h, vw, vh, out note), scale));
            }
        }
        finally { if (wasMin) ShowWindow(h, SW_SHOWMINNOACTIVE); }

        cols = Math.Max(1, Math.Min(cols, count));
        int rows = (count + cols - 1) / cols;
        int fw = frames[0].Width, fh = frames[0].Height, gap = 4;
        using (var sheet = new Bitmap(cols * fw + (cols - 1) * gap, rows * fh + (rows - 1) * gap))
        using (var g = Graphics.FromImage(sheet))
        using (var font = new Font("Segoe UI", Math.Max(10, fh / 18), FontStyle.Bold))
        {
            g.Clear(Color.Black);
            for (int i = 0; i < frames.Count; i++)
            {
                int x = (i % cols) * (fw + gap), y = (i / cols) * (fh + gap);
                g.DrawImage(frames[i], x, y, fw, fh);
                string label = (i + 1) + "  " + times[i] + "ms";
                var size = g.MeasureString(label, font);
                g.FillRectangle(new SolidBrush(Color.FromArgb(170, 0, 0, 0)), x, y, size.Width + 8, size.Height + 4);
                g.DrawString(label, font, Brushes.White, x + 4, y + 2);
                frames[i].Dispose();
            }
            SaveImage(sheet, outPath);
            Console.WriteLine(sheet.Width + "x" + sheet.Height + " frames at " + string.Join(",", times));
        }
        return 0;
    }

    static int PrintRect(IntPtr h, int vw, int vh)
    {
        RECT v;
        if (!FindViewport(h, vw, vh, out v)) throw new Exception("viewport not found");
        Console.WriteLine(v.L + " " + v.T + " " + (v.R - v.L) + " " + (v.B - v.T));
        return 0;
    }

    static int Vk(string k)
    {
        k = k.ToLowerInvariant();
        int vk;
        if (named.TryGetValue(k, out vk)) return vk;
        if (k.Length == 1 && char.IsLetterOrDigit(k[0])) return char.ToUpperInvariant(k[0]);
        throw new Exception("unknown key " + k);
    }

    static void PostKey(IntPtr h, int vk, bool down)
    {
        uint scan = MapVirtualKey((uint)vk, 0);
        long l = 1 | ((long)scan << 16);
        if (extended.Contains(vk)) l |= 1L << 24;
        if (!down) l |= 0xC0000000L;
        PostMessage(h, down ? WM_KEYDOWN : WM_KEYUP, new IntPtr(vk), new IntPtr(l));
    }

    static int Key(IntPtr h, string key, int holdMs)
    {
        var keys = key.Split('+');
        if (holdMs != -2) foreach (var k in keys) PostKey(h, Vk(k), true);
        if (holdMs == -1) return 0;
        if (holdMs > 0) Thread.Sleep(holdMs);
        for (int i = keys.Length - 1; i >= 0; i--) PostKey(h, Vk(keys[i]), false);
        return 0;
    }

    static int Mouse(IntPtr h, string button, int holdMs)
    {
        bool right = button == "right";
        if (holdMs != -2) PostMessage(h, right ? WM_RBUTTONDOWN : WM_LBUTTONDOWN, new IntPtr(right ? 2 : 1), IntPtr.Zero);
        if (holdMs == -1) return 0;
        if (holdMs > 0) Thread.Sleep(holdMs);
        PostMessage(h, right ? WM_RBUTTONUP : WM_LBUTTONUP, IntPtr.Zero, IntPtr.Zero);
        return 0;
    }

    static void SendMouse(uint flags)
    {
        var input = new INPUT { type = 0, mi = new MOUSEINPUT { dwFlags = flags } };
        SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    // roblox takes the click position from the real cursor, so this one has to borrow it (and focus) briefly
    static int Click(IntPtr h, int x, int y, string button, int vw, int vh)
    {
        IntPtr prev = GetForegroundWindow();
        POINT old;
        GetCursorPos(out old);

        keybd_event(0x12, 0, 0, UIntPtr.Zero);   // alt tap lets a background app take the foreground
        keybd_event(0x12, 0, KEYUP, UIntPtr.Zero);
        if (IsIconic(h)) { ShowWindow(h, SW_RESTORE); Thread.Sleep(400); }
        SetForegroundWindow(h);
        Thread.Sleep(120);

        RECT v;
        int ox, oy;
        if (vw > 0 && FindViewport(h, vw, vh, out v)) { ox = v.L; oy = v.T; }
        else { RECT r; GetWindowRect(h, out r); ox = r.L; oy = r.T; }

        bool right = button == "right";
        SetCursorPos(ox + x, oy + y);
        Thread.Sleep(60);                        // let roblox see the move before the press
        SendMouse(right ? MOUSE_RDOWN : MOUSE_LDOWN);
        Thread.Sleep(50);
        SendMouse(right ? MOUSE_RUP : MOUSE_LUP);
        Thread.Sleep(60);

        SetCursorPos(old.X, old.Y);
        if (prev != IntPtr.Zero && prev != h) SetForegroundWindow(prev);
        Console.WriteLine((ox + x) + " " + (oy + y));
        return 0;
    }

    // start studio minimized + not activated, so a test studio never jumps in front of the owner
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

    // a studio started minimized never lays its viewport out. show it without activating, then send it to the
    // back of the z-order: real size, full-speed rendering, and it stays behind whatever the owner is doing
    static int Settle(IntPtr h)
    {
        ShowWindow(h, 4);                                          // SW_SHOWNOACTIVATE
        SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x1 | 0x2 | 0x10); // HWND_BOTTOM, NOSIZE | NOMOVE | NOACTIVATE
        return 0;
    }

    static int Launch(string[] args)
    {
        var cmd = new StringBuilder("\"" + args[1] + "\"");
        for (int i = 2; i < args.Length; i++) cmd.Append(" \"" + args[i] + "\"");
        var si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)), dwFlags = 1, wShowWindow = 7 }; // STARTF_USESHOWWINDOW, SW_SHOWMINNOACTIVE
        PROCESS_INFORMATION pi;
        if (!CreateProcess(null, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x00000008, IntPtr.Zero, null, ref si, out pi)) // DETACHED_PROCESS
            throw new Exception("CreateProcess failed " + Marshal.GetLastWin32Error());
        CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        Console.WriteLine(pi.dwProcessId);
        return 0;
    }

    static int Keys(IntPtr h, string combo)
    {
        var keys = combo.ToLowerInvariant().Split('+');
        IntPtr prev = GetForegroundWindow();

        // windows only lets the foreground app hand out focus, tapping alt first gets around that
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        keybd_event(0x12, 0, KEYUP, UIntPtr.Zero);
        if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
        SetForegroundWindow(h);
        Thread.Sleep(250);

        foreach (var k in keys) keybd_event((byte)Vk(k), 0, 0, UIntPtr.Zero);
        for (int i = keys.Length - 1; i >= 0; i--) keybd_event((byte)Vk(keys[i]), 0, KEYUP, UIntPtr.Zero);
        Thread.Sleep(400);

        if (prev != IntPtr.Zero && prev != h) SetForegroundWindow(prev);
        return 0;
    }

    /*
        ------ audio ------
        mutes a process the way the volume mixer does: every audio session it owns, on every active output
        device (studio can be on a headset while the default is speakers). nothing inside the place changes.
        a process with no session yet (hasn't opened audio) prints nothing, the hub tries again later.
        the dead methods in these interfaces are only there to keep the vtable slots in order, don't trim them
    */
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator
    {
        int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection
    {
        int GetCount(out int count);
        int Item(int index, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice
    {
        int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2
    {
        int GetAudioSessionControl(IntPtr a, int b, out IntPtr c);
        int GetSimpleAudioVolume(IntPtr a, int b, out IntPtr c);
        int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator
    {
        int GetCount(out int count);
        int GetSession(int index, out IAudioSessionControl2 session);
    }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2
    {
        int GetState(out int s);
        int GetDisplayName(out IntPtr s);
        int SetDisplayName(IntPtr a, IntPtr b);
        int GetIconPath(out IntPtr s);
        int SetIconPath(IntPtr a, IntPtr b);
        int GetGroupingParam(out Guid g);
        int SetGroupingParam(IntPtr a, IntPtr b);
        int RegisterAudioSessionNotification(IntPtr a);
        int UnregisterAudioSessionNotification(IntPtr a);
        int GetSessionIdentifier(out IntPtr s);
        int GetSessionInstanceIdentifier(out IntPtr s);
        int GetProcessId(out uint pid);
    }

    [ComImport, Guid("87CE5498-68D6-44E5-9215-6F9D7D5C9C5D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ISimpleAudioVolume
    {
        int SetMasterVolume(float level, ref Guid ctx);
        int GetMasterVolume(out float level);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid ctx);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }

    // what windows 11 (26200) actually hands out for another process's session: ISimpleAudioVolume comes back E_NOINTERFACE
    [ComImport, Guid("1C158861-B533-4B30-B1CF-E853E51C59B8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IChannelAudioVolume
    {
        int GetChannelCount(out int count);
        int SetChannelVolume(int index, float level, ref Guid ctx);
        int GetChannelVolume(int index, out float level);
        int SetAllVolumes(int count, [MarshalAs(UnmanagedType.LPArray)] float[] levels, ref Guid ctx);
        int GetAllVolumes(int count, [MarshalAs(UnmanagedType.LPArray), Out] float[] levels);
    }
    // audio com objects live on their own STA thread, main is MTA
    static int OnSta(Func<int> f)
    {
        int code = 1;
        Exception err = null;
        var t = new Thread(() => { try { code = f(); } catch (Exception e) { err = e; } });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
        if (err != null) throw err;
        return code;
    }

    // winhelper mute <on|off|state> <pid,pid,...>  -> pid<TAB>0|1 for every session of those pids (after the change)
    static int Mute(string mode, string pidList)
    {
        var pids = new HashSet<uint>();
        foreach (var p in pidList.Split(',')) if (p.Length > 0) pids.Add(uint.Parse(p));
        var seen = new Dictionary<uint, bool>();
        var iid = typeof(IAudioSessionManager2).GUID;
        var ctx = Guid.Empty;

        var devices = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDeviceCollection list;
        devices.EnumAudioEndpoints(0, 1, out list);                // eRender, DEVICE_STATE_ACTIVE
        int deviceCount; list.GetCount(out deviceCount);
        for (int d = 0; d < deviceCount; d++)
        {
            IMMDevice dev; list.Item(d, out dev);
            object o;
            if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) continue; // CLSCTX_ALL
            IAudioSessionEnumerator sessions;
            if (((IAudioSessionManager2)o).GetSessionEnumerator(out sessions) != 0) continue;
            int n; sessions.GetCount(out n);
            for (int i = 0; i < n; i++)
            {
                IAudioSessionControl2 s; sessions.GetSession(i, out s);
                uint pid; s.GetProcessId(out pid);
                if (!pids.Contains(pid)) continue;
                bool muted = false;
                // the mixer's own mute when the session hands it out, otherwise zero every channel (same silence)
                var vol = s as ISimpleAudioVolume;
                if (vol != null)
                {
                    if (mode != "state") vol.SetMute(mode == "on", ref ctx);
                    vol.GetMute(out muted);
                }
                var ch = s as IChannelAudioVolume;
                if (ch != null)
                {
                    int count; ch.GetChannelCount(out count);
                    var levels = new float[count];
                    if (mode == "on" && vol == null) { ch.SetAllVolumes(count, levels, ref ctx); }
                    if (mode == "off") { for (int c = 0; c < count; c++) levels[c] = 1; ch.SetAllVolumes(count, levels, ref ctx); }
                    ch.GetAllVolumes(count, levels);
                    bool silent = count > 0;
                    foreach (var l in levels) if (l > 0.001f) silent = false;
                    muted = muted || silent;
                }                // one process can have a session per device, it only counts as muted if all of them are
                seen[pid] = (seen.ContainsKey(pid) ? seen[pid] : true) && muted;
            }
        }
        foreach (var kv in seen) Console.WriteLine(kv.Key + "\t" + (kv.Value ? 1 : 0));
        return 0;
    }
}
