// Windows-free state machine. All commands are one-shot. An unacknowledged
// action is never retried, especially not a toggle or final consent.
using System;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;

namespace Neko.Interaction
{
    internal enum Candidate { Baseline, Web, Electron, Native, Tauri }
    internal enum Mode { Ready, Active, Pair }
    internal enum Step { Home, Form, Address, Secret, Verify, Consent, Selection, Active }
    internal enum Command { Open, WriteAddress, WriteFixtureKey, Verify, SelectBasic, Start }

    public sealed class Result
    {
        public bool Ok { get; }
        public string Stage { get; }
        public long VisibleMs { get; }
        public long ReadyMs { get; }
        public long ElapsedMs { get; }

        internal Result(bool ok, string stage, long visible, long ready, long elapsed)
        {
            Ok = ok;
            Stage = stage;
            VisibleMs = visible;
            ReadyMs = ok ? ready : -1;
            ElapsedMs = elapsed;
        }
    }

    internal static class Policy
    {
        internal static bool Loopback(string origin)
        {
            if (origin == null || origin.Length > 22) return false;
            var match = Regex.Match(origin, @"\Ahttp://127\.0\.0\.1:([1-9][0-9]{3,4})\z");
            return match.Success && int.TryParse(match.Groups[1].Value, out int port)
                && port >= 1024 && port <= 65535;
        }

        internal static bool Permitted(Candidate candidate, Mode mode, string origin)
        {
            if (!Enum.IsDefined(candidate) || !Enum.IsDefined(mode)) return false;
            return mode == Mode.Pair ? candidate != Candidate.Baseline && Loopback(origin)
                : string.IsNullOrEmpty(origin);
        }

        internal static bool Isolated(ProcessStartInfo info, Candidate candidate, Mode mode)
        {
            string home = info.WorkingDirectory;
            bool Matches(string key, string value) => info.Environment.TryGetValue(key, out var actual)
                && string.Equals(actual,value,StringComparison.OrdinalIgnoreCase);
            if (!Path.IsPathFullyQualified(home) || !Path.GetFileName(home).StartsWith("neko-hosted-",StringComparison.Ordinal) ||
                info.UseShellExecute || !info.RedirectStandardOutput || !info.RedirectStandardError ||
                !Matches("NEKO_NEXT_HOME",home) || !Matches("TEMP",Path.Combine(home,"TEMP")) ||
                !Matches("TMP",Path.Combine(home,"TEMP")) || info.Environment.ContainsKey("NODE_OPTIONS") ||
                !string.IsNullOrEmpty(info.Arguments)) return false;
            if (candidate == Candidate.Native || candidate == Candidate.Tauri) {
                return info.ArgumentList.Count == 0 && Matches("USERPROFILE",home) &&
                    Matches("APPDATA",Path.Combine(home,"APPDATA")) && Matches("LOCALAPPDATA",Path.Combine(home,"LOCALAPPDATA")) &&
                    (candidate == Candidate.Native || Matches("WEBVIEW2_USER_DATA_FOLDER",Path.Combine(home,"webview")));
            }
            // Chromium needs the disposable worker's shell folders before main.
            // No need to inspect their values. Check the explicit data location.
            int runtime = 0;
            foreach (string arg in info.ArgumentList) {
                if (arg.StartsWith("--user-data-dir",StringComparison.OrdinalIgnoreCase)) {
                    if (arg != "--user-data-dir="+Path.Combine(home,"runtime")) return false;
                    runtime++;
                }
                if (arg.StartsWith("--inspect",StringComparison.OrdinalIgnoreCase) ||
                    arg.StartsWith("--remote-debugging",StringComparison.OrdinalIgnoreCase)) return false;
            }
            return runtime == 1 && (candidate != Candidate.Baseline ||
                (Matches("NEKO_BASELINE_HOSTED","1") && info.Environment.TryGetValue("NEKO_BASELINE_ORIGIN",out string origin) &&
                 Loopback(origin) && Matches("NEKO_BASELINE_MODE",mode == Mode.Active ? "common" : "default")));
        }

        internal static string FileName(Candidate candidate) => candidate switch
        {
            Candidate.Baseline => "NekoStatus.exe",
            Candidate.Web or Candidate.Electron => "NekoNextElectron.exe",
            Candidate.Native => "NekoNextNative.exe",
            Candidate.Tauri => "NekoNextTauri.exe",
            _ => throw new ArgumentException()
        };

        internal static string Product(Candidate candidate) => candidate switch
        {
            Candidate.Baseline => "NekoStatus",
            Candidate.Web or Candidate.Electron => "Neko Next",
            Candidate.Native => "Neko Next Native",
            Candidate.Tauri => "Neko Next Tauri",
            _ => throw new ArgumentException()
        };

        internal static string Title(Candidate candidate) =>
            candidate == Candidate.Baseline ? "Neko Status - 仪表盘" : "Neko Next";

        internal static string Button(Candidate candidate, bool active) => candidate == Candidate.Baseline
            ? (active ? "停止上报" : "开始上报") : (active ? "暂停分享" : "连接服务");

        // Baseline ships a static "停止上报" placeholder. Only its hydrated
        // state replaces "在线上报中" with "运行中" or "已停止".
        internal static string Marker(Candidate candidate, bool active) => candidate == Candidate.Baseline
            ? (active ? "运行中" : "已停止") : (active ? "正在分享" : "只在本机");

        internal static bool MatchesButton(Candidate candidate, string text, bool active)
        {
            if (text == null) return false;
            if (candidate == Candidate.Baseline) {
                // Chromium may include one Phosphor icon in the button label.
                text = text.Trim();
                if (text.Length > 0 && text[0] >= '\ue000' && text[0] <= '\uf8ff')
                    text = text.Substring(1).TrimStart();
            }
            return text == Button(candidate, active);
        }
    }

    internal interface ISurface
    {
        long Now { get; }
        long VisibleMs { get; }
        bool Attach();
        bool Home(bool active);
        bool Form();
        bool AddressMatches();
        bool Consent(bool selected);
        void Apply(Command command);
    }

    internal sealed class Workflow
    {
        readonly ISurface screen;
        readonly bool pairing;
        Step step;
        long first = -1, after = 0;
        internal const int PollMs = 25;

        internal Workflow(ISurface screen, Candidate candidate, Mode mode, string origin)
        {
            if (!Policy.Permitted(candidate, mode, origin)) throw new ArgumentException();
            this.screen = screen;
            pairing = mode == Mode.Pair;
            step = mode == Mode.Active ? Step.Active : Step.Home;
        }

        internal string Stage => screen.VisibleMs < 0 ? "Window" : step.ToString();
        internal Result Failure(string stage) => new Result(false, stage, screen.VisibleMs, -1, screen.Now);

        // Never carry a positive observation over a stale provider or a hidden frame.
        internal void Interrupted() { first = -1; }

        bool StableHome(bool active)
        {
            if (!screen.Home(active)) { Interrupted(); return false; }
            long now = screen.Now;
            if (first < 0) first = now;
            return now - first >= PollMs;
        }

        void Send(Command action, Step next, int settle = PollMs)
        {
            if (!pairing) throw new InvalidOperationException();
            first = -1;
            screen.Apply(action);
            after = screen.Now + settle;
            step = next;
        }

        internal Result Tick()
        {
            if (screen.Now < after) return null;
            if (!screen.Attach()) { Interrupted(); return null; }
            switch (step)
            {
                case Step.Home:
                case Step.Active:
                    if (!StableHome(step == Step.Active)) break;
                    if (pairing && step == Step.Home) Send(Command.Open, Step.Form);
                    else return new Result(true, step == Step.Active ? "Active" : "Ready", screen.VisibleMs, first, screen.Now);
                    break;
                case Step.Form:
                    if (screen.Form()) Send(Command.WriteAddress, Step.Address);
                    break;
                case Step.Address:
                    if (screen.AddressMatches()) Send(Command.WriteFixtureKey, Step.Secret, 100);
                    break;
                case Step.Secret:
                    // Never read back a password. The separate consent page
                    // is the acknowledgement that verification succeeded.
                    if (screen.AddressMatches() && screen.Form()) Send(Command.Verify, Step.Verify);
                    break;
                case Step.Verify:
                    if (screen.Consent(false)) Send(Command.SelectBasic, Step.Consent);
                    break;
                case Step.Consent:
                    if (screen.Consent(true)) step = Step.Selection;
                    break;
                case Step.Selection:
                    // Check the complete grant again on a fresh snapshot.
                    if (screen.Consent(true)) Send(Command.Start, Step.Active);
                    else step = Step.Consent;
                    break;
                default: throw new InvalidOperationException();
            }
            return null;
        }
    }
}
