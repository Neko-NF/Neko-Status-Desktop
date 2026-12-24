// Compiled in memory before measurement. No UIA desktop root, application
// injection, focus calls, hooks, simulated keys, screenshots or clipboard.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Automation;
using Microsoft.Win32.SafeHandles;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace Neko.Interaction
{
    internal enum Signal
    {
        Identity, Exited, Window, Provider, ForeignProvider, HomeState, HomeButton,
        AddressField, PasswordField, Remember, Readback, VerifyButton, ConsentOrigin,
        Cadence, DeviceScope, TitleScope, ImageScope, StartButton, Mutation, Timeout
    }

    internal sealed class Halt : Exception
    {
        internal readonly Signal Code;
        internal Halt(Signal code) { Code = code; }
    }

    internal sealed class Windows : ISurface
    {
        delegate bool Visit(IntPtr window, IntPtr state);
        [DllImport("user32")] static extern bool EnumThreadWindows(uint thread, Visit visit, IntPtr state);
        [DllImport("user32")] static extern bool EnumChildWindows(IntPtr parent, Visit visit, IntPtr state);
        [DllImport("user32")] static extern bool IsChild(IntPtr parent, IntPtr child);
        [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
        [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32")] static extern bool IsIconic(IntPtr window);
        [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(
            IntPtr window, StringBuilder text, int capacity);
        [DllImport("kernel32", CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(
            SafeProcessHandle process, uint flags, StringBuilder image, ref int length);

        readonly Process owner;
        readonly Candidate candidate;
        readonly string program, origin;
        readonly Stopwatch watch, budget;
        readonly bool pairing;
        readonly DateTime started;
        IntPtr window;
        AutomationElement root;
        internal Signal Last { get; private set; } = Signal.Window;
        public long Now => watch.ElapsedMilliseconds;
        public long VisibleMs { get; private set; } = -1;
        internal bool Expired => budget.ElapsedMilliseconds >= 40000 || !watch.IsRunning;

        static bool Same(string left, string right) =>
            string.Equals(left, right, StringComparison.OrdinalIgnoreCase);

        static string Image(Process process)
        {
            // MainModule enumeration can race the loader on a cold launch.
            var image = new StringBuilder(32768);
            int length = image.Capacity;
            if (!QueryFullProcessImageName(process.SafeHandle,0,image,ref length))
                throw new Halt(Signal.Identity);
            return image.ToString();
        }

        internal Windows(Process owner, string program, Candidate candidate, Mode mode,
                         string origin, Stopwatch watch, Stopwatch budget)
        {
            this.owner = owner;
            this.program = program;
            this.candidate = candidate;
            this.origin = origin;
            this.watch = watch;
            this.budget = budget;
            pairing = mode == Mode.Pair;
            if (!OperatingSystem.IsWindows() || !Environment.Is64BitProcess ||
                Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true" ||
                Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT") != "github-hosted" ||
                Environment.GetEnvironmentVariable("RUNNER_OS") != "Windows" ||
                Environment.GetEnvironmentVariable("RUNNER_ARCH") != "X64" ||
                !Policy.Permitted(candidate, mode, origin) || !watch.IsRunning ||
                !Path.IsPathFullyQualified(program) || !Same(Path.GetFullPath(program),program) ||
                Path.GetFileName(program) != Policy.FileName(candidate) ||
                owner == null || owner.HasExited || !Same(Image(owner),program) ||
                !Same(owner.StartInfo.FileName,program) || owner.StartInfo.UseShellExecute)
                throw new Halt(Signal.Identity);
            var file = new FileInfo(program);
            if (!file.Exists || file.Attributes.HasFlag(FileAttributes.ReparsePoint) ||
                FileVersionInfo.GetVersionInfo(program).ProductName != Policy.Product(candidate))
                throw new Halt(Signal.Identity);
            // The same executable/product name is used for Web and Electron.
            // Bind the actual launched image to the caller's absolute path,
            // and require the collector's fresh per-round application profile.
            var info = owner.StartInfo;
            var home = new DirectoryInfo(info.WorkingDirectory);
            if (!home.Exists || home.Attributes.HasFlag(FileAttributes.ReparsePoint) ||
                !Policy.Isolated(info,candidate,mode))
                throw new Halt(Signal.Identity);
            started = owner.StartTime.ToUniversalTime();
        }

        bool Owned(IntPtr hwnd) =>
            hwnd != IntPtr.Zero && !owner.HasExited &&
            GetWindowThreadProcessId(hwnd,out uint pid) != 0 && pid == owner.Id;

        bool Visible(IntPtr hwnd)
        {
            if (!Owned(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
            var text = new StringBuilder(96);
            GetWindowText(hwnd,text,text.Capacity);
            return text.ToString() == Policy.Title(candidate) && Owned(hwnd);
        }

        IntPtr Find()
        {
            owner.Refresh();
            IntPtr found = IntPtr.Zero;
            foreach (ProcessThread thread in owner.Threads) {
                using (thread) {
                    if (found != IntPtr.Zero) continue;
                    EnumThreadWindows((uint)thread.Id, (hwnd, _) => {
                        if (!Visible(hwnd)) return true;
                        found = hwnd;
                        return false;
                    }, IntPtr.Zero);
                }
            }
            return found;
        }

        public bool Attach()
        {
            Last = Signal.Window;
            if (owner.HasExited) throw new Halt(Signal.Exited);
            if (window == IntPtr.Zero) window = Find();
            if (!Visible(window)) return false;
            // Record window visibility before the first UIA provider request.
            if (VisibleMs < 0) VisibleMs = Now;
            Last = Signal.Provider;
            root = AutomationElement.FromHandle(window);
            if (root == null) return false;
            if (root.Current.ProcessId != owner.Id || !Visible(window)) throw new Halt(Signal.ForeignProvider);
            return true;
        }

        bool Embedded(int id)
        {
            // A WebView2 provider can run in the embedded browser process.
            // Accept it only for a real descendant HWND of this exact window.
            if (candidate == Candidate.Native || id <= 0 || !Visible(window)) return false;
            IntPtr child = IntPtr.Zero;
            EnumChildWindows(window, (hwnd, _) => {
                if (GetWindowThreadProcessId(hwnd,out uint pid) == 0 || pid != id) return true;
                child = hwnd;
                return false;
            },IntPtr.Zero);
            if (child == IntPtr.Zero || !IsChild(window,child)) return false;
            using var provider = Process.GetProcessById(id);
            if (provider.HasExited || provider.SessionId != owner.SessionId ||
                provider.StartTime.ToUniversalTime() < started) return false;
            string image = Image(provider);
            if (candidate == Candidate.Tauri) {
                string version = Path.GetDirectoryName(image);
                if (!Same(Path.GetFileName(image),"msedgewebview2.exe") ||
                    !Version.TryParse(Path.GetFileName(version),out _)) return false;
                string bank = Path.GetDirectoryName(version);
                if (!Same(bank,Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                        "Microsoft","EdgeWebView","Application")) &&
                    !Same(bank,Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                        "Microsoft","EdgeWebView","Application"))) return false;
            } else if (!Same(image,program)) return false;
            return !provider.HasExited && IsChild(window,child) &&
                GetWindowThreadProcessId(child,out uint current) != 0 && current == id;
        }

        void RequireOwner(AutomationElement element)
        {
            if (Expired) throw new Halt(Signal.Timeout);
            if (!Visible(window) || root.Current.ProcessId != owner.Id) throw new Halt(Signal.ForeignProvider);
            int provider = element.Current.ProcessId;
            if (provider != owner.Id && !Embedded(provider)) throw new Halt(Signal.ForeignProvider);
        }

        static PropertyCondition Named(string label) =>
            new PropertyCondition(AutomationElement.NameProperty, label);

        // All searches begin below a verified top-level window. Search by
        // exact label or known DOM id, never enumerate or serialize a tree.
        AutomationElement Control(Signal signal, ControlType type, string label,
                                  string id = null, string detail = null)
        {
            Last = signal;
            Condition target = Named(label);
            if (detail != null) target = new OrCondition(target,Named(label+" "+detail),Named(label+detail));
            if (id != null && candidate != Candidate.Native) {
                target = new OrCondition(target, new PropertyCondition(AutomationElement.AutomationIdProperty,id));
            }
            if (type != null) target = new AndCondition(target,
                new PropertyCondition(AutomationElement.ControlTypeProperty,type));
            if (signal == Signal.HomeState)
                target = new AndCondition(target,new PropertyCondition(AutomationElement.IsOffscreenProperty,false));
            var element = root.FindFirst(TreeScope.Descendants,target);
            if (element != null) RequireOwner(element);
            return element;
        }

        bool Text(Signal signal, string label) => Control(signal,null,label) != null;

        AutomationElement Button(Signal signal, string label, string id, bool enabled = true)
        {
            var el = Control(signal,ControlType.Button,label,id);
            if (el == null || el.Current.IsOffscreen || el.Current.IsEnabled != enabled) return null;
            if (signal == Signal.HomeButton) {
                if (!Policy.MatchesButton(candidate,el.Current.Name,label == Policy.Button(candidate,true))) return null;
            } else if (el.Current.Name != label) return null;
            if (enabled && !el.TryGetCurrentPattern(InvokePattern.Pattern,out _)) return null;
            return el;
        }

        AutomationElement Primary(bool active) => Button(Signal.HomeButton, Policy.Button(candidate,active),
            candidate == Candidate.Baseline ? "reportToggleBtn" : "primary-action");

        public bool Home(bool active) =>
            Text(Signal.HomeState,Policy.Marker(candidate,active)) && Primary(active) != null;

        AutomationElement Field(bool password)
        {
            var el = password ? Control(Signal.PasswordField,ControlType.Edit,"设备密钥","secret")
                              : Control(Signal.AddressField,ControlType.Edit,"服务地址","endpoint");
            if (el == null || !el.Current.IsEnabled || el.Current.IsOffscreen ||
                el.Current.IsPassword != password || !el.TryGetCurrentPattern(ValuePattern.Pattern,out var pattern) ||
                ((ValuePattern)pattern).Current.IsReadOnly) return null;
            return el;
        }

        bool Checked(Signal signal, string label, string detail, string id, bool expected)
        {
            var el = Control(signal,ControlType.CheckBox,label,id,detail);
            if (el == null || !el.TryGetCurrentPattern(TogglePattern.Pattern,out var pattern)) return false;
            return ((TogglePattern)pattern).Current.ToggleState == (expected ? ToggleState.On : ToggleState.Off);
        }

        bool Ephemeral() => Checked(Signal.Remember,"在本机记住设备密钥",
            "仅当前 Windows 账户可用，重启后分享仍关闭。","remember",false) ||
            Text(Signal.Remember,"此环境不保存密钥，退出后需重新配对。");

        public bool Form() => Field(false) != null && Field(true) != null && Ephemeral()
            && Button(Signal.VerifyButton,"验证并配对","connect") != null;

        public bool AddressMatches()
        {
            var field = Field(false);
            if (field == null) return false;
            Last = Signal.Readback;
            // No password Value is ever read. Only compare the synthetic origin.
            RequireOwner(field);
            return !field.Current.IsPassword &&
                ((ValuePattern)field.GetCurrentPattern(ValuePattern.Pattern)).Current.Value == origin;
        }

        const string DeviceInfo = "在线或离开、电源、版本和会话标识。验证时会发送设备指纹。";
        public bool Consent(bool selected) =>
            Text(Signal.ConsentOrigin,origin) &&
            Text(Signal.Cadence,"每 10 秒 发送一次。CPU 和内存读数始终留在本机。") &&
            Checked(Signal.DeviceScope,"设备状态",DeviceInfo,"basic",selected) &&
            Checked(Signal.TitleScope,"应用与窗口标题","包括程序名、文档名等私密文字。服务可能记录使用时段。","allow-title",false) &&
            Checked(Signal.ImageScope,"屏幕截图","仅主屏 16 × 10 色块保护图，仍可能透露配色和布局。","allow-screen",false) &&
            Button(Signal.StartButton,"确认并开始","start",selected) != null;

        void Invoke(AutomationElement button)
        {
            if (button == null) throw new Halt(Last);
            var pattern = (InvokePattern)button.GetCurrentPattern(InvokePattern.Pattern);
            RequireOwner(button);
            pattern.Invoke();
        }

        void Write(bool password)
        {
            var el = Field(password);
            if (el == null) throw new Halt(Last);
            var pattern = (ValuePattern)el.GetCurrentPattern(ValuePattern.Pattern);
            RequireOwner(el);
            if (el.Current.IsPassword != password) throw new Halt(Last);
            pattern.SetValue(password ? "neko-test-only" : origin);
        }

        public void Apply(Command command)
        {
            if (!pairing || candidate == Candidate.Baseline || !Policy.Loopback(origin))
                throw new Halt(Signal.Identity);
            try {
                switch (command) {
                    case Command.Open:
                        Invoke(Primary(false));
                        break;
                    case Command.WriteAddress:
                        if (!Ephemeral()) throw new Halt(Last);
                        Write(false);
                        break;
                    case Command.WriteFixtureKey:
                        if (!Ephemeral() || !AddressMatches()) throw new Halt(Last);
                        Write(true);
                        break;
                    case Command.Verify:
                        if (!Ephemeral() || !AddressMatches()) throw new Halt(Last);
                        Invoke(Button(Signal.VerifyButton,"验证并配对","connect"));
                        break;
                    case Command.SelectBasic:
                        var el = Control(Signal.DeviceScope,ControlType.CheckBox,"设备状态","basic",DeviceInfo);
                        if (el == null || !el.Current.IsEnabled || el.Current.IsOffscreen) throw new Halt(Last);
                        var pattern = (TogglePattern)el.GetCurrentPattern(TogglePattern.Pattern);
                        RequireOwner(el);
                        if (pattern.Current.ToggleState != ToggleState.Off) throw new Halt(Last);
                        pattern.Toggle();
                        break;
                    case Command.Start:
                        if (!Consent(true)) throw new Halt(Last);
                        Invoke(Button(Signal.StartButton,"确认并开始","start"));
                        break;
                    default: throw new Halt(Signal.Mutation);
                }
            } catch (Halt) { throw; }
            // Do not retry a stale action. Its side effect may already have occurred.
            catch { throw new Halt(Last); }
        }
    }

    public static class Probe
    {
        public static Task<Result> Start(Process owner, string program, string variant,
                                         string mode, Stopwatch watch, string origin)
        {
            var budget = Stopwatch.StartNew();
            return Task.Run(() => {
                Windows surface = null;
                Workflow workflow = null;
                Result Failed(string reason) => workflow == null
                    ? new Result(false,reason,-1,-1,watch?.ElapsedMilliseconds ?? -1) : workflow.Failure(reason);
                try {
                    if (!Enum.TryParse<Candidate>(variant,out var candidate) || candidate.ToString() != variant ||
                        !Enum.TryParse<Mode>(mode,out var operation) || operation.ToString() != mode)
                        return Failed("Identity");
                    surface = new Windows(owner,program,candidate,operation,origin,watch,budget);
                    workflow = new Workflow(surface,candidate,operation,origin);
                    while (!surface.Expired) {
                        try {
                            var ready = workflow.Tick();
                            if (ready != null) return ready;
                        } catch (ElementNotAvailableException) { workflow.Interrupted(); }
                        catch (COMException) { workflow.Interrupted(); }
                        Thread.Sleep(Workflow.PollMs);
                    }
                    return Failed(workflow.Stage+"-"+surface.Last);
                } catch (Halt halt) {
                    return Failed((workflow == null ? "" : workflow.Stage+"-")+halt.Code);
                } catch {
                    return Failed(workflow == null ? "Identity" : workflow.Stage+"-"+surface.Last);
                }
            });
        }
    }
}
