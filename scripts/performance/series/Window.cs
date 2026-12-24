// Compiled in memory by the disposable Windows comparison driver.
// Only process-scoped top-level windows can be inspected or changed.
using Microsoft.Win32.SafeHandles;
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace Neko.Series
{
    public sealed class Measurement
    {
        public bool Visible { get; }
        public bool Minimized { get; }
        public int Width { get; }
        public int Height { get; }
        public int Dpi { get; }
        public int ScreenWidth { get; }
        public int ScreenHeight { get; }

        internal Measurement(bool shown, bool minimized, int dpi, Rect screen, Rect client)
        {
            // Never let an iconic window count as tray residence.
            Visible = shown || minimized;
            Minimized = minimized;
            Width = client.Width;
            Height = client.Height;
            Dpi = dpi;
            ScreenWidth = screen.Width;
            ScreenHeight = screen.Height;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct Rect
    {
        public int Left, Top, Right, Bottom;
        internal int Width => checked(Right - Left);
        internal int Height => checked(Bottom - Top);
    }

    public static class Window
    {
        [StructLayout(LayoutKind.Sequential)]
        struct Point { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)]
        struct Monitor { public int Size; public Rect Screen, Work; public int Flags; }

        delegate bool Visitor(IntPtr window, IntPtr arg);
        [DllImport("kernel32", CharSet = CharSet.Unicode)]
        static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, StringBuilder path, ref int length);
        [DllImport("user32")] static extern bool EnumThreadWindows(uint thread, Visitor visit, IntPtr arg);
        [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32")] static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32")] static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32")] static extern bool IsZoomed(IntPtr hwnd);
        [DllImport("user32", CharSet = CharSet.Unicode)]
        static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int length);
        [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
        [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr hwnd);
        [DllImport("user32")] static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
        [DllImport("user32")] static extern bool ClientToScreen(IntPtr hwnd, ref Point point);
        [DllImport("user32")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
        [DllImport("user32")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
        [DllImport("user32")] static extern IntPtr MonitorFromPoint(Point point, uint flags);
        [DllImport("user32", CharSet = CharSet.Unicode)]
        static extern bool GetMonitorInfo(IntPtr monitor, ref Monitor data);
        [DllImport("user32")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after,
            int x, int y, int width, int height, uint flags);
        [DllImport("user32", CharSet = CharSet.Unicode)]
        static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

        const uint NoZOrder = 0x0004, NoActivate = 0x0010, NoOwnerZOrder = 0x0200, AsyncPosition = 0x4000;
        internal const uint PositionFlags = NoZOrder | NoActivate | NoOwnerZOrder | AsyncPosition;
        internal const int HiddenTimeoutMs = 12000;
        static readonly ConditionalWeakTable<Process, Target> Targets = new ConditionalWeakTable<Process, Target>();

        // Errors are closed categories. Never expose paths, titles, PIDs or handles.
        sealed class Fault : InvalidOperationException { internal Fault(string code) : base(code) {} }

        internal static (string Exe, string Product, string Title) Expected(string variant) => variant switch
        {
            "Baseline" => ("NekoStatus.exe", "NekoStatus", "Neko Status - 仪表盘"),
            "Web" or "Electron" => ("NekoNextElectron.exe", "Neko Next", "Neko Next"),
            "Native" => ("NekoNextNative.exe", "Neko Next Native", "Neko Next"),
            "Tauri" => ("NekoNextTauri.exe", "Neko Next Tauri", "Neko Next"),
            _ => throw new Fault("WindowVariant")
        };

        sealed class Target
        {
            internal readonly int Pid;
            internal readonly long Started;
            internal readonly string Variant, Title;
            internal IntPtr Last;

            internal Target(Process owner, string variant)
            {
                var expected = Expected(variant);
                var info = owner.StartInfo;
                var file = new FileInfo(info.FileName);
                string home = info.WorkingDirectory;
                var image = new StringBuilder(32768);
                int length = image.Capacity;
                if (info.UseShellExecute || !Path.IsPathFullyQualified(info.FileName) ||
                    !Path.IsPathFullyQualified(home) || !Path.GetFileName(home).StartsWith("neko-hosted-",StringComparison.Ordinal) ||
                    !info.Environment.TryGetValue("NEKO_NEXT_HOME",out string local) ||
                    !string.Equals(home,local,StringComparison.OrdinalIgnoreCase) ||
                    file.Name != expected.Exe || !file.Exists || file.Attributes.HasFlag(FileAttributes.ReparsePoint) ||
                    !QueryFullProcessImageName(owner.SafeHandle,0,image,ref length) ||
                    !string.Equals(image.ToString(),file.FullName,StringComparison.OrdinalIgnoreCase) ||
                    FileVersionInfo.GetVersionInfo(file.FullName).ProductName != expected.Product ||
                    (variant == "Baseline" && (!info.Environment.TryGetValue("NEKO_BASELINE_HOSTED",out var test) || test != "1")))
                    throw new Fault("WindowIdentity");
                Pid = owner.Id;
                Started = owner.StartTime.ToFileTimeUtc();
                Variant = variant;
                Title = expected.Title;
            }

            internal bool Matches(IntPtr hwnd)
            {
                if (hwnd == IntPtr.Zero || GetWindowThreadProcessId(hwnd,out uint pid) == 0 || pid != Pid) return false;
                var title = new StringBuilder(96);
                GetWindowText(hwnd,title,title.Capacity);
                return title.ToString() == Title &&
                    GetWindowThreadProcessId(hwnd,out uint current) != 0 && current == Pid;
            }

            internal IntPtr Find(Process owner)
            {
                // A retained window can also be destroyed and recreated after
                // the grace period. Revalidate the handle on every observation.
                if (Matches(Last) && (IsWindowVisible(Last) || IsIconic(Last))) return Last;
                owner.Refresh();
                IntPtr found = IntPtr.Zero;
                bool duplicate = false;
                foreach (ProcessThread thread in owner.Threads) {
                    using (thread) {
                        EnumThreadWindows((uint)thread.Id, (hwnd, ignored) => {
                            if (!Matches(hwnd) || (!IsWindowVisible(hwnd) && !IsIconic(hwnd))) return true;
                            if (found != IntPtr.Zero && found != hwnd) duplicate = true;
                            found = hwnd;
                            return true;
                        }, IntPtr.Zero);
                    }
                }
                if (duplicate) throw new Fault("WindowAmbiguous");
                if (owner.HasExited) throw new Fault("WindowExited");
                return Last = found;
            }
        }

        static T WithTarget<T>(Process owner, string variant, Func<Target,T> operation)
        {
            try {
                if (!OperatingSystem.IsWindows() || RuntimeInformation.ProcessArchitecture != Architecture.X64 ||
                    Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true" ||
                    Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT") != "github-hosted" ||
                    Environment.GetEnvironmentVariable("RUNNER_OS") != "Windows" ||
                    Environment.GetEnvironmentVariable("RUNNER_ARCH") != "X64")
                    throw new Fault("WindowHost");
                if (owner == null || owner.HasExited) throw new Fault("WindowExited");
                var target = Targets.GetValue(owner,p => new Target(p,variant));
                lock (target) {
                    if (owner.Id != target.Pid || owner.StartTime.ToFileTimeUtc() != target.Started ||
                        target.Variant != variant) throw new Fault("WindowIdentity");
                    return operation(target);
                }
            } catch (Fault) { throw; }
            catch { throw new Fault("WindowUnavailable"); }
        }

        static T Physical<T>(Func<T> measure)
        {
            // Per-monitor V2 only for this thread and this synchronous call.
            // Both frame insets and monitor bounds must use physical pixels.
            IntPtr previous = SetThreadDpiAwarenessContext(new IntPtr(-4));
            if (previous == IntPtr.Zero) throw new Fault("WindowDpi");
            try { return measure(); }
            finally {
                if (SetThreadDpiAwarenessContext(previous) == IntPtr.Zero) throw new Fault("WindowDpiRestore");
            }
        }

        static Measurement Read(Process owner, Target target, IntPtr hwnd, out Rect work, out Rect client)
        {
            var monitor = new Monitor { Size = Marshal.SizeOf<Monitor>() };
            // No mapped window left: only monitor dimensions remain meaningful.
            IntPtr display = hwnd == IntPtr.Zero ? MonitorFromPoint(default,1u) : MonitorFromWindow(hwnd,2u);
            if (display == IntPtr.Zero || !GetMonitorInfo(display,ref monitor) ||
                monitor.Screen.Width <= 0 || monitor.Screen.Height <= 0 ||
                monitor.Work.Width <= 0 || monitor.Work.Height <= 0) throw new Fault("WindowMonitor");
            work = monitor.Work;
            client = default;
            if (hwnd == IntPtr.Zero) return new Measurement(false,false,0,monitor.Screen,client);
            if (owner.HasExited || !target.Matches(hwnd)) throw new Fault("WindowReplaced");
            bool minimized = IsIconic(hwnd);
            bool visible = IsWindowVisible(hwnd);
            int dpi = checked((int)GetDpiForWindow(hwnd));
            if (dpi <= 0) throw new Fault("WindowDpi");
            if (visible && !minimized) {
                if (!GetClientRect(hwnd,out Rect area)) throw new Fault("WindowClient");
                var a = new Point { X = area.Left, Y = area.Top };
                var b = new Point { X = area.Right, Y = area.Bottom };
                if (!ClientToScreen(hwnd,ref a) || !ClientToScreen(hwnd,ref b)) throw new Fault("WindowClient");
                client = new Rect { Left = a.X, Top = a.Y, Right = b.X, Bottom = b.Y };
                if (client.Width <= 0 || client.Height <= 0) throw new Fault("WindowClient");
            }
            if (owner.HasExited || !target.Matches(hwnd)) throw new Fault("WindowReplaced");
            return new Measurement(visible,minimized,dpi,monitor.Screen,client);
        }

        // Use observed non-client insets, including asymmetric invisible borders.
        // Center the frame when possible, then the client. Oversized clients
        // keep the baseline dashboard at the top left, or the new footer in view.
        internal static Rect Placement(Rect work, Rect frame, Rect client, int width, int height, bool baseline)
        {
            checked {
                int left = client.Left-frame.Left, top = client.Top-frame.Top;
                int right = frame.Right-client.Right, bottom = frame.Bottom-client.Bottom;
                if (width <= 0 || height <= 0 || work.Width <= 0 || work.Height <= 0 ||
                    client.Width <= 0 || client.Height <= 0 || Math.Min(Math.Min(left,right),Math.Min(top,bottom)) < 0)
                    throw new Fault("WindowGeometry");
                int w = width+left+right, h = height+top+bottom;
                int x = w <= work.Width ? work.Left+(work.Width-w)/2
                    : work.Left+(baseline && width > work.Width ? 0 : (work.Width-width)/2)-left;
                int y = h <= work.Height ? work.Top+(work.Height-h)/2
                    : work.Top+(height <= work.Height ? (work.Height-height)/2 : baseline ? 0 : work.Height-height)-top;
                return new Rect { Left = x, Top = y, Right = x+w, Bottom = y+h };
            }
        }

        static void RequireVisible(Process owner, Target target, IntPtr hwnd)
        {
            if (owner.HasExited || !target.Matches(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd))
                throw new Fault("WindowNotVisible");
        }

        public static Measurement Inspect(Process owner, string variant) =>
            WithTarget(owner,variant,target => Physical(() => Read(owner,target,target.Find(owner),out _,out _)));

        public static Measurement Fit(Process owner, string variant, int width, int height) =>
            WithTarget(owner,variant,target => Physical(() => {
                IntPtr hwnd = target.Find(owner);
                var watch = Stopwatch.StartNew();
                int stable = 0;
                long next = 0;
                Rect previous = default;
                while (watch.ElapsedMilliseconds < 4000) {
                    RequireVisible(owner,target,hwnd);
                    if (IsZoomed(hwnd) || !GetWindowRect(hwnd,out Rect frame)) throw new Fault("WindowFrame");
                    var result = Read(owner,target,hwnd,out Rect work,out Rect client);
                    // A resize can commit between Win32 calls. Never derive
                    // frame insets from two different layouts.
                    if (!GetWindowRect(hwnd,out Rect again)) throw new Fault("WindowFrame");
                    if (!frame.Equals(again)) {
                        stable = 0;
                        Thread.Sleep(25);
                        continue;
                    }
                    var desired = Placement(work,frame,client,width,height,variant == "Baseline");
                    // A window manager can constrain placement on a small
                    // monitor. Its client size must still be exactly as requested.
                    bool positioned = desired.Left == frame.Left && desired.Top == frame.Top;
                    bool settled = next > 0 && watch.ElapsedMilliseconds >= next &&
                        frame.Equals(previous) && client.Left < work.Right && client.Right > work.Left &&
                        client.Top < work.Bottom && client.Bottom > work.Top;
                    previous = frame;
                    if (result.Width == width && result.Height == height && (positioned || settled)) {
                        if (++stable >= 3) return result;
                    } else {
                        stable = 0;
                        if (watch.ElapsedMilliseconds >= next) {
                            RequireVisible(owner,target,hwnd);
                            if (!SetWindowPos(hwnd,IntPtr.Zero,desired.Left,desired.Top,desired.Width,desired.Height,PositionFlags))
                                throw new Fault("WindowPosition");
                            next = watch.ElapsedMilliseconds + 250;
                        }
                    }
                    Thread.Sleep(25);
                }
                throw new Fault("WindowFitTimeout");
            }));

        public static void Hide(Process owner, string variant)
        {
            WithTarget(owner,variant,target => {
                IntPtr hwnd = target.Find(owner);
                RequireVisible(owner,target,hwnd);
                if (!PostMessage(hwnd,0x0010,IntPtr.Zero,IntPtr.Zero)) throw new Fault("WindowClose");
                return true;
            });
        }

        internal static Task<long> UntilHidden(Func<bool> inspect, Stopwatch watch)
        {
            if (watch == null || !watch.IsRunning) return Task.FromException<long>(new Fault("WindowClock"));
            long remaining = HiddenTimeoutMs-watch.ElapsedMilliseconds;
            if (remaining <= 0) return Task.FromException<long>(new TimeoutException("WindowHideTimeout"));
            var deadline = Stopwatch.StartNew();
            return Task.Run(() => {
                while (watch.IsRunning && watch.ElapsedMilliseconds < HiddenTimeoutMs &&
                    deadline.ElapsedMilliseconds < remaining) {
                    bool hidden = inspect();
                    long elapsed = watch.ElapsedMilliseconds;
                    if (hidden && watch.IsRunning && elapsed < HiddenTimeoutMs && deadline.ElapsedMilliseconds < remaining)
                        return elapsed;
                    Thread.Sleep(10);
                }
                throw new TimeoutException("WindowHideTimeout");
            }).WaitAsync(TimeSpan.FromMilliseconds(remaining));
        }

        public static Task<long> WaitHidden(Process owner, string variant, Stopwatch watch) =>
            UntilHidden(() => WithTarget(owner,variant,target => {
                IntPtr hwnd = target.Find(owner);
                if (hwnd == IntPtr.Zero) return true;
                if (IsIconic(hwnd)) throw new Fault("WindowMinimized");
                return false;
            }),watch);
    }
}
