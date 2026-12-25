// Compiled in memory by ui-check.ps1. No desktop-wide window search,
// forced focus, keyboard hooks, input-queue attachment, or global input.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

public static class NekoNativeUi
{
    private delegate bool Visitor(IntPtr hwnd, IntPtr arg);
    [DllImport("user32.dll")]
    private static extern bool EnumThreadWindows(uint thread, Visitor visit, IntPtr arg);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")]
    private static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int capacity);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int capacity);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr key, IntPtr flags);

    private static bool Owned(Process owner, IntPtr hwnd)
    {
        uint pid;
        return hwnd != IntPtr.Zero && !owner.HasExited &&
            GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == owner.Id;
    }

    public static bool Visible(Process owner, IntPtr hwnd)
    {
        if (!Owned(owner, hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd))
            return false;
        var title = new StringBuilder(64);
        GetWindowText(hwnd, title, title.Capacity);
        return title.ToString() == "Neko Next" && Owned(owner, hwnd);
    }

    public static bool Hidden(Process owner, IntPtr hwnd)
    {
        return Owned(owner, hwnd) && !IsWindowVisible(hwnd) && !IsIconic(hwnd);
    }

    public static bool Released(Process owner, IntPtr hwnd)
    {
        return hwnd != IntPtr.Zero && !owner.HasExited &&
            (GetWindowThreadProcessId(hwnd, out uint pid) == 0 || pid != owner.Id);
    }

    public static IntPtr Find(Process owner)
    {
        if (owner.HasExited) throw new InvalidOperationException();
        owner.Refresh();
        IntPtr main = IntPtr.Zero;
        foreach (ProcessThread thread in owner.Threads)
        {
            EnumThreadWindows((uint)thread.Id, (hwnd, ignored) => {
                if (!Visible(owner, hwnd)) return true;
                main = hwnd;
                return false;
            }, IntPtr.Zero);
            if (main != IntPtr.Zero) break;
        }
        return main;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct Box
    {
        public int Left, Top, Right, Bottom;
        internal int Width => checked(Right - Left);
        internal int Height => checked(Bottom - Top);
        internal bool Contains(double x, double y, double width, double height) =>
            width > 0 && height > 0 && x >= Left - 1 && y >= Top - 1 &&
            x + width <= Right + 1 && y + height <= Bottom + 1;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    struct MonitorInfo { public int Size; public Box Screen, Work; public int Flags; }
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int GetAwarenessFromDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Box box);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Box box);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref Point point);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after,
        int x, int y, int width, int height, uint flags);

    // Both UIA rectangles and this snapshot are in physical screen pixels.
    // Report only extents, never HWNDs, PIDs, titles or screen coordinates.
    public sealed class Geometry
    {
        internal readonly Box Frame, Client, Work;
        public int Dpi { get; }
        public bool Maximized { get; }
        public int Width => Client.Width;
        public int Height => Client.Height;
        public int FrameWidth => Frame.Width;
        public int FrameHeight => Frame.Height;
        public int WorkWidth => Work.Width;
        public int WorkHeight => Work.Height;
        // Maximized windows normally extend their invisible resize border
        // outside rcWork. Record client visibility separately in either mode.
        public bool Constrained => Maximized ? Width > WorkWidth || Height > WorkHeight
            : FrameWidth > WorkWidth || FrameHeight > WorkHeight;
        public bool ClientInWorkArea => Work.Contains(Client.Left,Client.Top,Width,Height);
        public bool FrameInWorkArea => Work.Contains(Frame.Left,Frame.Top,FrameWidth,FrameHeight);
        public bool Wide => (long)Width * 96 >= (long)860 * Dpi;
        public bool InClient(double x, double y, double w, double h) => Client.Contains(x,y,w,h);
        public bool OnDesktop(double x, double y, double w, double h) => Work.Contains(x,y,w,h);
        public int Pixels(int logical) => checked((int)Math.Round(logical * (Dpi / 96.0), MidpointRounding.AwayFromZero));

        // Observe a natural open without issuing SetWindowPos. Account for
        // real non-client extents, including invisible resize borders.
        public bool FitsOpening(int logicalWidth, int logicalHeight)
        {
            if (Maximized || Client.Left < Frame.Left || Client.Right > Frame.Right ||
                Client.Top < Frame.Top || Client.Bottom > Frame.Bottom) return false;
            int availableW = WorkWidth - (FrameWidth - Width);
            int availableH = WorkHeight - (FrameHeight - Height);
            return Width == Math.Max(Pixels(344), Math.Min(Pixels(logicalWidth), availableW)) &&
                Height == Math.Max(Pixels(401), Math.Min(Pixels(logicalHeight), availableH)) &&
                Frame.Left >= Work.Left - 1 && Frame.Top >= Work.Top - 1 &&
                (FrameWidth > WorkWidth ? Frame.Left <= Work.Left + 1 : Frame.Right <= Work.Right + 1) &&
                (FrameHeight > WorkHeight ? Frame.Top <= Work.Top + 1 : Frame.Bottom <= Work.Bottom + 1);
        }

        internal Geometry(int dpi, bool maximized, Box frame, Box client, Box work)
        {
            if (dpi <= 0 || client.Width <= 0 || client.Height <= 0 ||
                work.Width <= 0 || work.Height <= 0 || frame.Width <= 0 || frame.Height <= 0)
                throw new InvalidOperationException();
            Dpi = dpi; Maximized = maximized; Frame = frame; Client = client; Work = work;
        }

        // Keep the chrome on screen if possible, then prioritize the client.
        // On smaller desktops expose each edge in turn at full resolution.
        static int Axis(int start, int available, int size, int inset, int outer, bool end)
        {
            if (outer <= available) return start + (available - outer) / 2;
            if (size <= available) return start + (available - size) / 2 - inset;
            return start + (end ? available - size : 0) - inset;
        }
        internal Box Placement(int logicalWidth, int logicalHeight, bool footer)
        {
            checked {
                if (Maximized || Client.Left < Frame.Left || Client.Top < Frame.Top ||
                    Client.Right > Frame.Right || Client.Bottom > Frame.Bottom ||
                    (logicalWidth,logicalHeight) is not ((344,401) or (520,716) or (960,716)))
                    throw new InvalidOperationException();
                int w = Pixels(logicalWidth), h = Pixels(logicalHeight);
                int outerW = w + Frame.Width - Width, outerH = h + Frame.Height - Height;
                int x = Axis(Work.Left,WorkWidth,w,Client.Left-Frame.Left,outerW,!footer);
                int y = Axis(Work.Top,WorkHeight,h,Client.Top-Frame.Top,outerH,footer);
                return new Box { Left=x, Top=y, Right=x+outerW, Bottom=y+outerH };
            }
        }
    }

    // PageDown is also used by the separate installed-package check. Window
    // size and taskbar commands are confined to this probe's blank profile.
    static void RequireFixture(Process owner, IntPtr hwnd)
    {
        var spec = owner.StartInfo;
        string folder = spec.WorkingDirectory;
        var name = new StringBuilder(64);
        var title = new StringBuilder(64);
        if (!OperatingSystem.IsWindows() || Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true" ||
            Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT") != "github-hosted" ||
            Environment.GetEnvironmentVariable("RUNNER_OS") != "Windows" ||
            Environment.GetEnvironmentVariable("RUNNER_ARCH") != "X64" || RuntimeInformation.ProcessArchitecture != Architecture.X64 ||
            !Path.IsPathFullyQualified(folder) || !Path.GetFileName(folder).StartsWith("neko-native-ui-",StringComparison.Ordinal) ||
            !spec.Environment.TryGetValue("NEKO_NEXT_HOME",out string home) || home != Path.Combine(folder,"profile") ||
            !Path.IsPathFullyQualified(spec.FileName) || Path.GetFileName(spec.FileName) != "NekoNextNative.exe" || spec.UseShellExecute ||
            !Owned(owner,hwnd) || !IsWindowVisible(hwnd) ||
            GetClassName(hwnd,name,name.Capacity) == 0 || name.ToString() != "Window Class" ||
            GetWindowText(hwnd,title,title.Capacity) == 0 || title.ToString() != "Neko Next" || !Owned(owner,hwnd))
            throw new InvalidOperationException();
    }

    static Geometry Measure(Process owner, IntPtr hwnd)
    {
        RequireFixture(owner,hwnd);
        var info = new MonitorInfo { Size=Marshal.SizeOf<MonitorInfo>() };
        var monitor = MonitorFromWindow(hwnd,2);
        int dpi = checked((int)GetDpiForWindow(hwnd));
        if (IsIconic(hwnd) || GetAwarenessFromDpiAwarenessContext(GetWindowDpiAwarenessContext(hwnd)) != 2 ||
            monitor == IntPtr.Zero || !GetMonitorInfo(monitor,ref info) ||
            !GetWindowRect(hwnd,out Box frame) || !GetClientRect(hwnd,out Box area))
            throw new InvalidOperationException();
        var a = new Point { X=area.Left, Y=area.Top };
        var b = new Point { X=area.Right, Y=area.Bottom };
        if (!ClientToScreen(hwnd,ref a) || !ClientToScreen(hwnd,ref b) || !Owned(owner,hwnd))
            throw new InvalidOperationException();
        var client = new Box { Left=a.X, Top=a.Y, Right=b.X, Bottom=b.Y };
        return new Geometry(dpi,IsZoomed(hwnd),frame,client,info.Work);
    }

    static Geometry Physical(Func<Geometry> query)
    {
        IntPtr previous = SetThreadDpiAwarenessContext(new IntPtr(-4)); // PMv2 on this thread only
        if (previous == IntPtr.Zero) throw new InvalidOperationException();
        try { return query(); }
        finally {
            if (SetThreadDpiAwarenessContext(previous) == IntPtr.Zero) throw new InvalidOperationException();
        }
    }

    public static Geometry Inspect(Process owner, IntPtr hwnd) => Physical(() => Measure(owner,hwnd));

    public static Geometry Fit(Process owner, IntPtr hwnd, int width, int height, bool footer) =>
        Physical(() => {
            var before = Measure(owner,hwnd);
            var target = before.Placement(width,height,footer);
            // No activation, z-order change or synchronous cross-thread wait.
            const uint flags = 0x0010 | 0x0004 | 0x0200 | 0x4000;
            RequireFixture(owner,hwnd);
            if (!SetWindowPos(hwnd,IntPtr.Zero,target.Left,target.Top,target.Width,target.Height,flags))
                throw new InvalidOperationException();
            var timer = Stopwatch.StartNew();
            int stable = 0;
            Geometry prior = null;
            while (timer.ElapsedMilliseconds < 5000) {
                Thread.Sleep(35);
                var after = Measure(owner,hwnd);
                bool same = prior != null && prior.Frame.Equals(after.Frame) && prior.Client.Equals(after.Client);
                // On a constrained desktop the second placement may only
                // move the window. Allow the Shell to clamp its position
                // after a grace period. UIA still has to prove visibility.
                bool placed = after.Frame.Left == target.Left && after.Frame.Top == target.Top;
                bool settled = timer.ElapsedMilliseconds >= 350 && (after.Constrained || after.ClientInWorkArea);
                if (same && (placed || settled) && !after.Maximized && after.Dpi == before.Dpi &&
                    after.Width == before.Pixels(width) && after.Height == before.Pixels(height)) {
                    if (++stable >= 2) return after;
                } else stable = 0;
                prior = after;
            }
            throw new TimeoutException();
        });

    public static bool Minimized(Process owner, IntPtr hwnd)
    {
        RequireFixture(owner,hwnd);
        return IsIconic(hwnd);
    }

    static void SystemCommand(Process owner, IntPtr hwnd, int command)
    {
        RequireFixture(owner,hwnd);
        if (!PostMessage(hwnd,0x0112,new IntPtr(command),IntPtr.Zero)) throw new InvalidOperationException();
    }
    public static void Minimize(Process owner, IntPtr hwnd) => SystemCommand(owner,hwnd,0xf020);
    public static void Maximize(Process owner, IntPtr hwnd) => SystemCommand(owner,hwnd,0xf030);
    public static void Restore(Process owner, IntPtr hwnd) => SystemCommand(owner,hwnd,0xf120);

    private static void Press(Process owner, IntPtr hwnd, int key, int scan)
    {
        // The high byte holds the extended flag for VK_NEXT. A key-up may
        // follow window hiding, but never goes to a new owner of the HWND.
        int down = 1 | (scan << 16);
        int up = down | unchecked((int)0xc0000000);
        if (!Visible(owner, hwnd) ||
            !PostMessage(hwnd, 0x0100, new IntPtr(key), new IntPtr(down)) ||
            !Owned(owner, hwnd) ||
            !PostMessage(hwnd, 0x0101, new IntPtr(key), new IntPtr(up)))
            throw new InvalidOperationException();
    }

    public static void Escape(Process owner, IntPtr hwnd)
    {
        Press(owner, hwnd, 0x1b, 0x01);
    }

    public static void Backspace(Process owner, IntPtr hwnd)
    {
        Press(owner, hwnd, 0x08, 0x0e);
    }

    public static void Tab(Process owner, IntPtr hwnd)
    {
        Press(owner, hwnd, 0x09, 0x0f);
    }

    public static void Enter(Process owner, IntPtr hwnd)
    {
        Press(owner, hwnd, 0x0d, 0x1c);
    }

    public static void PageDown(Process owner, IntPtr hwnd)
    {
        Press(owner, hwnd, 0x22, 0x151);
    }
}
