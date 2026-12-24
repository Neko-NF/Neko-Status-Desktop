// The two allowed messages and the ownership checks mirror native/window-smoke.ps1.
// The watcher is independent of PowerShell's PerfProc and CIM collection time.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace Neko.Hosted {
    public static class Desktop {
        delegate bool Visitor(IntPtr window, IntPtr arg);
        [DllImport("user32")] static extern bool EnumWindows(Visitor visitor, IntPtr arg);
        [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
        [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32")] static extern bool IsIconic(IntPtr window);
        [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
        [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
        [DllImport("user32", CharSet=CharSet.Unicode)] static extern bool PostMessage(IntPtr window, uint msg, IntPtr wParam, IntPtr lParam);

        static IntPtr Find(Process process, string observer) {
            if (process.HasExited) throw new InvalidOperationException("Owner exited");
            IntPtr match = IntPtr.Zero;
            int id = process.Id;
            EnumWindows((w, arg) => {
                if (GetWindowThreadProcessId(w, out uint owner) == 0 || owner != id) return true;
                var text = new StringBuilder(128);
                if (observer == null) {
                    if (!IsWindowVisible(w)) return true;
                    GetWindowText(w, text, text.Capacity);
                    if (text.ToString() != "Neko Next") return true;
                } else {
                    GetClassName(w, text, text.Capacity);
                    if (text.ToString() != observer) return true;
                }
                match = w;
                return false;
            }, IntPtr.Zero);
            return match;
        }

        public static bool Matches(Process process, bool visible) {
            var window = Find(process, null);
            // A minimized fallback is not a successful tray transition.
            return visible ? window != IntPtr.Zero && !IsIconic(window) : window == IntPtr.Zero;
        }

        // Preflight only. Classify our own top-level dialog, never forward
        // its title, its contents, child text, window handle or PID.
        public static string StartupState(Process process) {
            if (process.HasExited) return "early-exit";
            var result = "no-window";
            int id = process.Id;
            EnumWindows((w, arg) => {
                if (GetWindowThreadProcessId(w, out uint owner) == 0 || owner != id || !IsWindowVisible(w)) return true;
                var text = new StringBuilder(128);
                GetWindowText(w, text, text.Capacity);
                switch (text.ToString()) {
                    case "启动失败": result = "start-failed"; break;
                    case "Neko 已在运行": result = "already-running"; break;
                    case "无法打开 Neko": result = "navigation-failed"; break;
                    case "Neko Next": result = "window"; break;
                    case "Error": result = "runtime-error"; break;
                    default: result = "other-window"; break;
                }
                return false;
            }, IntPtr.Zero);
            return result;
        }

        public static void Notify(Process process, string variant, bool exit) {
            if (variant != "Tauri" && variant != "Native" && variant != "Electron")
                throw new ArgumentException("Unexpected candidate");
            string observer = exit && variant != "Electron" ? "NekoNext" + variant + ".SystemEvents" : null;
            var w = Find(process, observer);
            if (w == IntPtr.Zero || GetWindowThreadProcessId(w, out uint owner) == 0 ||
                owner != process.Id || process.HasExited ||
                !PostMessage(w, exit ? 0x16u : 0x10u, exit ? new IntPtr(1) : IntPtr.Zero, IntPtr.Zero))
                throw new InvalidOperationException("Dedicated window unavailable");
        }

        public static Task<long> Watch(Process owner, string phase, Stopwatch clock) {
            return Task.Run(() => {
                if (phase == "exit") {
                    if (owner.WaitForExit(12000)) return clock.ElapsedMilliseconds;
                } else {
                    while (clock.ElapsedMilliseconds < 40000) {
                        if (Matches(owner, phase != "hide")) return clock.ElapsedMilliseconds;
                        Thread.Sleep(10);
                    }
                }
                throw new TimeoutException("Transition timeout");
            });
        }

        public static Process Launch(ProcessStartInfo info) {
            var process = Process.Start(info);
            // Never forward candidate output. Drain both bounded OS pipes.
            _ = process.StandardOutput.BaseStream.CopyToAsync(System.IO.Stream.Null);
            _ = process.StandardError.BaseStream.CopyToAsync(System.IO.Stream.Null);
            return process;
        }
    }
}
