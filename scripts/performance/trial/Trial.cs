// Compile beside interaction/Windows.cs for the same hosted process and profile checks.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Automation;

namespace Neko.Interaction
{
    public static class Trial
    {
        static readonly string[] Choices = { "编辑器", "便笺", "无标题", "未识别" };

        [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] struct Box { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] struct MonitorInfo { public int Size; public Box Screen, Work; public int Flags; }
        [DllImport("user32")] static extern bool ClientToScreen(IntPtr hwnd, ref Point origin);
        [DllImport("user32")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
        [DllImport("user32", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
        [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

        sealed class Panel
        {
            readonly Process owner;
            readonly IntPtr hwnd;
            readonly AutomationElement root;

            internal Panel(Process process, string program, Stopwatch clock, bool home)
            {
                if (Thread.CurrentThread.GetApartmentState() != ApartmentState.MTA)
                    throw new InvalidOperationException();
                owner = process;
                var guard = new Windows(owner, program, Candidate.Native, Mode.Ready,
                    "", clock, Stopwatch.StartNew());
                if (!guard.Attach() || (home && !guard.Home(false))) throw new InvalidOperationException();
                owner.Refresh();
                hwnd = owner.MainWindowHandle;
                if (hwnd == IntPtr.Zero) throw new InvalidOperationException();
                root = AutomationElement.FromHandle(hwnd);
                Check();
            }

            void Check()
            {
                owner.Refresh();
                if (owner.HasExited || owner.MainWindowHandle != hwnd || root.Current.ProcessId != owner.Id)
                    throw new InvalidOperationException();
            }

            AutomationElement Find(ControlType type, string name)
            {
                var matches = root.FindAll(TreeScope.Descendants, new AndCondition(
                    new PropertyCondition(AutomationElement.ProcessIdProperty, owner.Id),
                    new PropertyCondition(AutomationElement.NameProperty, name),
                    new PropertyCondition(AutomationElement.ControlTypeProperty, type),
                    new PropertyCondition(AutomationElement.IsOffscreenProperty, false)));
                if (matches.Count == 0) return null;
                if (matches.Count != 1 || matches[0].Current.ProcessId != owner.Id ||
                    !matches[0].Current.IsEnabled) throw new InvalidOperationException();
                return matches[0];
            }

            // A complete, exclusive selection must be observable. No click retries.
            SelectionItemPattern State(int expected, int target)
            {
                SelectionItemPattern action = null;
                for (int i = 0; i < Choices.Length; ++i) {
                    var radio = Find(ControlType.RadioButton, Choices[i]);
                    if (radio == null) return null;
                    var item = (SelectionItemPattern)radio.GetCurrentPattern(SelectionItemPattern.Pattern);
                    if (item.Current.IsSelected != (i == expected)) return null;
                    if (i == target) action = item;
                }
                Check();
                return action;
            }

            bool Observed(int target)
            {
                // AccessKit may replace nodes after a transition. Never retry
                // a mutation, a foreign owner or an ambiguous control.
                try { return State(target, target) != null; }
                catch (ElementNotAvailableException) { return false; }
            }

            internal bool VisibleOptions(int width, int height, int dpi)
            {
                double[] Bounds(ControlType type, string name)
                {
                    var control = Find(type, name);
                    if (control == null || !control.Current.IsKeyboardFocusable)
                        throw new InvalidOperationException();
                    var rect = control.Current.BoundingRectangle;
                    return new[] { rect.Left, rect.Top, rect.Right, rect.Bottom };
                }
                // Use physical coordinates on this worker thread only. Width,
                // height and DPI come from the verified client, not the frame.
                var previous = SetThreadDpiAwarenessContext(new IntPtr(-4));
                if (previous == IntPtr.Zero) throw new InvalidOperationException();
                try {
                    var origin = new Point();
                    var monitor = new MonitorInfo { Size = Marshal.SizeOf<MonitorInfo>() };
                    if (!ClientToScreen(hwnd, ref origin) ||
                        !GetMonitorInfo(MonitorFromWindow(hwnd, 2), ref monitor)) return false;
                    var work = monitor.Work;
                    var boxes = new double[8][];
                    boxes[0] = new double[] { origin.X, origin.Y, origin.X + width, origin.Y + height };
                    boxes[1] = new double[] { work.Left, work.Top, work.Right, work.Bottom };
                    boxes[2] = Bounds(ControlType.Button, "返回");
                    boxes[3] = Bounds(ControlType.Button, "完成");
                    for (int i = 0; i < Choices.Length; ++i)
                        boxes[i + 4] = Bounds(ControlType.RadioButton, Choices[i]);
                    Check();
                    return TrialLayout.Accept(boxes, dpi);
                } finally {
                    if (SetThreadDpiAwarenessContext(previous) == IntPtr.Zero) throw new InvalidOperationException();
                }
            }

            internal long Open(Stopwatch watch)
            {
                var button = Find(ControlType.Button, "隐私试算");
                var action = (InvokePattern)button.GetCurrentPattern(InvokePattern.Pattern);
                Check();
                action.Invoke();
                while (watch.ElapsedMilliseconds < 10000) {
                    if (Observed(0)) return watch.ElapsedMilliseconds;
                    Thread.Sleep(25);
                }
                throw new TimeoutException();
            }

            internal long[][] Switch(Stopwatch clock, long begin, int count)
            {
                if (count != 4 && count != 90) throw new ArgumentException();
                var trace = new long[count][];
                for (int i = 0; i < count; ++i) {
                    long due = 500 + 2000 * i;
                    long wait;
                    while ((wait = begin + due - clock.ElapsedMilliseconds) > 0)
                        Thread.Sleep(checked((int)wait));
                    int target = (i + 1) % Choices.Length;
                    var action = State(i % Choices.Length, target);
                    long at = clock.ElapsedMilliseconds - begin;
                    if (action == null || at < due || at > due + 500) throw new InvalidOperationException();
                    var timer = Stopwatch.StartNew();
                    action.Select();
                    long returned = timer.Elapsed.Ticks / 10;
                    int polls = 1;
                    while (!Observed(target)) {
                        if (timer.ElapsedMilliseconds >= 1000) throw new TimeoutException();
                        Thread.Sleep(25);
                        ++polls;
                    }
                    long us = timer.Elapsed.Ticks / 10;
                    if (us > 1000000) throw new TimeoutException();
                    trace[i] = new long[] { target, at, returned, us, polls };
                }
                return trace;
            }

            internal bool Initial() => State(0, 0) != null;
        }

        public static Task<long> Open(Process owner, string program, Stopwatch watch) =>
            Task.Run(() => new Panel(owner, program, watch, true).Open(watch));

        public static Task<bool> Layout(Process owner, string program, Stopwatch clock, int width, int height, int dpi) =>
            Task.Run(() => new Panel(owner, program, clock, false).VisibleOptions(width, height, dpi));

        public static Task<long[][]> Switch(Process owner, string program, Stopwatch clock, long begin, int count) =>
            Task.Run(() => new Panel(owner, program, clock, false).Switch(clock, begin, count));

        public static Task<bool> Verify(Process owner, string program, Stopwatch clock, bool home) =>
            Task.Run(() => {
                var panel = new Panel(owner, program, clock, home);
                return home || panel.Initial();
            });
    }
}
