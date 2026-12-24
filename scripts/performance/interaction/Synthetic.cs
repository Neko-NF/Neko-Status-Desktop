// Compiled with a private copy of the workflow by Test-Probe.ps1 only.
// The synthetic surface deliberately offers no password getter or raw input.
namespace Neko.Interaction.Synthetic
{
    using System;
    using System.Collections.Generic;
    using System.Diagnostics;
    using System.IO;

    internal sealed class Frame : ISurface
    {
        internal readonly List<Command> Commands = new List<Command>();
        internal bool Shown, Active, Local, FormReady, Readback, ScopeSafe, Selected;
        public long Now { get; set; }
        public long VisibleMs { get; private set; } = -1;

        public bool Attach()
        {
            if (Shown && VisibleMs < 0) VisibleMs = Now;
            return Shown;
        }
        public bool Home(bool active) => active ? Active : Local;
        public bool Form() => FormReady;
        public bool AddressMatches() => Readback;
        public bool Consent(bool selected) => ScopeSafe && selected == Selected;

        public void Apply(Command command)
        {
            if (Commands.Contains(command)) throw new Exception("Repeated mutation");
            Commands.Add(command);
            if (command == Command.Open) Local = false;
            if (command == Command.Verify) FormReady = false;
        }

        internal Result Pump(Workflow flow, int times = 1)
        {
            for (int index=0; index<times; index++) {
                Now += Workflow.PollMs;
                var result = flow.Tick();
                if (result != null) return result;
            }
            return null;
        }
    }

    public static class Checks
    {
        static int checks;
        const string Fixture = "http://127.0.0.1:54321";
        static void Expect(bool ok)
        {
            checks++;
            if (!ok) throw new Exception("Synthetic check " + checks);
        }

        static void Identity(Candidate candidate)
        {
            var info = new ProcessStartInfo(Policy.FileName(candidate)) {
                WorkingDirectory = Path.Combine(Path.GetTempPath(),"neko-hosted-fake"),
                UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true,
            };
            info.Environment.Clear();
            string root = info.WorkingDirectory;
            info.Environment["NEKO_NEXT_HOME"] = root;
            info.Environment["TMP"] = info.Environment["TEMP"] = Path.Combine(root,"TEMP");
            Expect(!Policy.Isolated(info,candidate,Mode.Ready));
            if (candidate == Candidate.Native || candidate == Candidate.Tauri) {
                info.Environment["USERPROFILE"] = root;
                info.Environment["APPDATA"] = Path.Combine(root,"APPDATA");
                info.Environment["LOCALAPPDATA"] = Path.Combine(root,"LOCALAPPDATA");
                if (candidate == Candidate.Tauri) {
                    Expect(!Policy.Isolated(info,candidate,Mode.Ready));
                    info.Environment["WEBVIEW2_USER_DATA_FOLDER"] = Path.Combine(root,"webview");
                }
            } else {
                info.ArgumentList.Add("--user-data-dir="+Path.Combine(root,"runtime"));
                if (candidate == Candidate.Baseline) {
                    Expect(!Policy.Isolated(info,candidate,Mode.Ready));
                    info.Environment["NEKO_BASELINE_HOSTED"] = "1";
                    info.Environment["NEKO_BASELINE_MODE"] = "default";
                    info.Environment["NEKO_BASELINE_ORIGIN"] = Fixture;
                    Expect(!Policy.Isolated(info,candidate,Mode.Active));
                    info.Environment["NEKO_BASELINE_MODE"] = "common";
                    Expect(Policy.Isolated(info,candidate,Mode.Active));
                    info.Environment["NEKO_BASELINE_MODE"] = "default";
                }
                info.ArgumentList.Add("--user-data-dir="+Path.Combine(root,"other"));
                Expect(!Policy.Isolated(info,candidate,Mode.Ready));
                info.ArgumentList.RemoveAt(1);
                info.ArgumentList.Add("--remote-debugging-port=0");
                Expect(!Policy.Isolated(info,candidate,Mode.Ready));
                info.ArgumentList.RemoveAt(1);
            }
            Expect(Policy.Isolated(info,candidate,Mode.Ready));
            info.Environment["NEKO_NEXT_HOME"] = Path.Combine(root,"other");
            Expect(!Policy.Isolated(info,candidate,Mode.Ready));
        }

        static void Observe(Candidate candidate, bool active)
        {
            var frame = new Frame { Active = !active, Local = active };
            var flow = new Workflow(frame,candidate,active ? Mode.Active : Mode.Ready,"");
            Expect(frame.Pump(flow,3) == null);
            frame.Shown = true;
            Expect(frame.Pump(flow,2) == null);
            frame.Active = active;
            frame.Local = !active;
            Expect(frame.Pump(flow) == null);
            frame.Shown = false;
            Expect(frame.Pump(flow) == null);
            frame.Shown = true;
            Expect(frame.Pump(flow) == null);
            flow.Interrupted();
            var done = frame.Pump(flow,2);
            Expect(done != null && done.Ok && done.VisibleMs == 100 &&
                done.ReadyMs == 225 && done.ElapsedMs == 250 && frame.Commands.Count == 0);
        }

        static void Pair(Candidate candidate)
        {
            var frame = new Frame { Shown = true, Local = true };
            var flow = new Workflow(frame,candidate,Mode.Pair,Fixture);
            Expect(frame.Pump(flow,3) == null && frame.Commands.Count == 1);
            frame.FormReady = true;
            Expect(frame.Pump(flow,5) == null && frame.Commands.Count == 2);
            // Address mismatch: a writable field is insufficient to send the key.
            Expect(flow.Failure("Address").ReadyMs == -1 && frame.Commands.Count == 2);
            frame.Readback = true;
            Expect(frame.Pump(flow,3) == null && frame.Commands.Count == 3);
            frame.Readback = false;
            Expect(frame.Pump(flow,5) == null && frame.Commands.Count == 3);
            frame.Readback = true;
            Expect(frame.Pump(flow,8) == null && frame.Commands.Count == 4);
            // Never auto-approve a non-empty or unverified initial scope.
            frame.ScopeSafe = true;
            frame.Selected = true;
            Expect(frame.Pump(flow,3) == null && frame.Commands.Count == 4);
            frame.Selected = false;
            Expect(frame.Pump(flow,5) == null && frame.Commands.Count == 5);
            frame.Selected = true;
            frame.Pump(flow);
            frame.ScopeSafe = false;
            Expect(frame.Pump(flow,3) == null && frame.Commands.Count == 5);
            frame.ScopeSafe = true;
            Expect(frame.Pump(flow,5) == null && frame.Commands.Count == 6);
            frame.Active = true;
            var done = frame.Pump(flow,2);
            Expect(done != null && done.Ok && done.Stage == "Active");
            Expect(string.Join(",",frame.Commands) == "Open,WriteAddress,WriteFixtureKey,Verify,SelectBasic,Start");
        }

        public static int Run()
        {
            checks = 0;
            foreach (var bad in new[] { null, "", "http://localhost:54321", "http://[::1]:54321",
                "https://127.0.0.1:54321", "http://127.0.0.1:1023", "http://127.0.0.1:65536",
                "http://127.0.0.1:05432", "http://127.0.0.2:54321", "http://127.1:54321",
                "http://127.0.0.1:５４３２", "http://a@127.0.0.1:54321", Fixture+"/", Fixture+"#",
                Fixture+"?key", Fixture+"\n", " "+Fixture, Fixture+"@other" })
                Expect(!Policy.Loopback(bad));
            Expect(Policy.Loopback("http://127.0.0.1:1024") && Policy.Loopback("http://127.0.0.1:65535"));
            Expect(Policy.MatchesButton(Candidate.Baseline,"\ue000 停止上报",true));
            Expect(!Policy.MatchesButton(Candidate.Baseline,"停止上报服务",true));
            Expect(!Policy.MatchesButton(Candidate.Native,"暂停分享",false));
            Expect(Policy.Marker(Candidate.Baseline,true) != "在线上报中");
            foreach (var candidate in Enum.GetValues<Candidate>()) {
                Identity(candidate);
                Expect(!Policy.Permitted(candidate,Mode.Ready,Fixture));
                Expect(!Policy.Permitted(candidate,Mode.Active,Fixture));
                Expect(Policy.Permitted(candidate,Mode.Pair,Fixture) == (candidate != Candidate.Baseline));
                Observe(candidate,false);
                Observe(candidate,true);
                if (candidate != Candidate.Baseline) Pair(candidate);
            }
            return checks;
        }
    }
}
