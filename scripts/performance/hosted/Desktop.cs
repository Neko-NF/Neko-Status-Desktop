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
        [DllImport("user32")] static extern bool EnumChildWindows(IntPtr parent, Visitor visitor, IntPtr arg);
        [DllImport("user32", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(
            IntPtr window, uint msg, IntPtr size, StringBuilder buffer, uint flags, uint timeout, out IntPtr copied);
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

        // Preflight only. Return only a fixed startup category. No fragments of
        // the exception, identifiers or paths are written to output or a file.
        public static string StartupCategory(string message) {
            string[] markers = {
                "appData", "NEKO_NEXT_HOME", "userData", "sessionData", "setPath", "getPath",
                "MODULE_NOT_FOUND", "Cannot find module", "EACCES", "EPERM", "ENOENT", "EINVAL",
                "EEXIST", "ENAMETOOLONG", "ENOTDIR", "EISDIR", "ERR_INVALID_ARG_TYPE",
                "ERR_MODULE_NOT_FOUND", "ERR_REQUIRE_ESM", "ERR_DLOPEN_FAILED", "ERR_INVALID_URL",
                "Unable to find Electron app", "App threw an error", "SyntaxError", "ReferenceError",
                "TypeError", "Uncaught Exception", "main.cjs", "app.asar", "JavaScript",
                "permission", "directory", "file", "command line", "launch", "Invalid", "profile",
                "Failed", "loading", "Unable", "missing", "cannot", "could not", "Electron",
                "NODE_OPTIONS", "UV_", "Chromium", "sandbox", "V8", "snapshot", "process",
                "initializ", "unsupported", "runtime", "ICU", "resources", "proxy", "resolver",
                "network", "switch", "option", "flag", "stdin", "stdout", "stderr",
                "singleton", "access", "data", "Path", "path", "cache", "debugger", "DLL"
            };
            var result = "runtime-error";
            foreach (string marker in markers) {
                if (message.Contains(marker, StringComparison.Ordinal))
                    result += "-" + marker.Replace(' ', '_');
            }
            return result;
        }

        static string StartupError(IntPtr dialog, Process process) {
            var kind = new StringBuilder(64);
            GetClassName(dialog, kind, kind.Capacity);
            if (kind.ToString() != "#32770") return "runtime-error-custom";
            var result = "runtime-error";
            int id = process.Id;
            EnumChildWindows(dialog, (child, arg) => {
                if (process.HasExited) return false;
                if (GetWindowThreadProcessId(child, out uint owner) == 0 || owner != id) return true;
                var name = new StringBuilder(64);
                GetClassName(child, name, name.Capacity);
                if (!name.ToString().Equals("Static", StringComparison.OrdinalIgnoreCase)) return true;
                var buffer = new StringBuilder(4096);
                // WM_GETTEXT on this test process's error label, abort if hung.
                if (SendMessageTimeout(child, 0x000D, new IntPtr(buffer.Capacity), buffer, 2, 200,
                    out IntPtr copied) != IntPtr.Zero && copied.ToInt64() > 0) {
                    var category = StartupCategory(buffer.ToString()) + "-label";
                    if (category.Length > result.Length) result = category;
                }
                return true;
            }, IntPtr.Zero);
            return result;
        }

        // Never forward the title, its contents, window handle or PID.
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
                    case "Error": result = StartupError(w, process); break;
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
