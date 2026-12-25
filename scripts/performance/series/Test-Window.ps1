#Requires -Version 7.4
# All samples below are synthetic. No Process, HWND or display APIs are used.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$file = Join-Path $PSScriptRoot 'Window.cs'
# Test internal geometry and timing without exporting a test entry point from Window.cs.
$source = [IO.File]::ReadAllText($file).Replace('namespace Neko.Series','namespace Neko.Series.Synthetic')
$test = @'
namespace Neko.Series.Synthetic
{
    public static class WindowChecks
    {
        static int checks;
        static void Assert(bool condition)
        {
            if (!condition) throw new InvalidOperationException("Synthetic window check "+(checks+1));
            checks++;
        }
        static Rect Box(int x, int y, int width, int height) =>
            new Rect { Left=x, Top=y, Right=x+width, Bottom=y+height };

        static void Fits(Rect work, int scale, bool baseline)
        {
            int left=8*scale, top=31*scale, right=9*scale, bottom=7*scale;
            Rect frame=Box(77,-45,640+left+right,560+top+bottom);
            Rect client=Box(frame.Left+left,frame.Top+top,640,560);
            Rect placed=Window.Placement(work,frame,client,1200,720,baseline);
            Rect actual=Box(placed.Left+left,placed.Top+top,placed.Width-left-right,placed.Height-top-bottom);
            Assert(actual.Width==1200 && actual.Height==720);
            if (placed.Width<=work.Width) {
                Assert(placed.Left==work.Left+(work.Width-placed.Width)/2);
            } else if (baseline && work.Width<1200) {
                Assert(actual.Left==work.Left);
            } else {
                Assert(Math.Abs(actual.Left+actual.Right-work.Left-work.Right)<=1);
            }
            if (placed.Height<=work.Height) {
                Assert(placed.Top==work.Top+(work.Height-placed.Height)/2);
            } else if (work.Height>=720) {
                Assert(actual.Top>=work.Top && actual.Bottom<=work.Bottom);
            } else {
                Assert(baseline ? actual.Top==work.Top : actual.Bottom==work.Bottom);
            }
            Assert(Window.Placement(work,placed,actual,1200,720,baseline).Equals(placed));
        }

        public static int Run()
        {
            checks=0;
            Assert(Window.Expected("Native").Exe=="NekoNextNative.exe");
            Assert(Window.Expected("Tauri").Product=="Neko Next Tauri");
            Assert(Window.Expected("Web")==Window.Expected("Electron"));
            Assert(Window.Expected("Baseline").Title=="Neko Status - 仪表盘");
            bool rejected=false;
            try { Window.Expected("Unexpected"); } catch (InvalidOperationException) { rejected=true; }
            Assert(rejected);
            Assert(Window.PositionFlags==(0x0004u | 0x0010u | 0x0200u | 0x4000u));
            Rect monitor=Box(-1920,-420,1920,1080);
            var measured=new Measurement(true,false,144,monitor,Box(-1650,-100,1200,720));
            Assert(measured.Visible && !measured.Minimized && measured.Dpi==144);
            Assert(measured.Width==1200 && measured.Height==720);
            Assert(measured.ScreenWidth==1920 && measured.ScreenHeight==1080);
            var hidden=new Measurement(false,false,0,monitor,default);
            Assert(!hidden.Visible && !hidden.Minimized && hidden.Width==0 && hidden.Height==0 && hidden.Dpi==0);
            foreach (bool visible in new[] { true,false }) {
                var minimized=new Measurement(visible,true,96,monitor,default);
                Assert(minimized.Visible && minimized.Minimized);
                foreach (int scale in new[] { 1,2,3 }) {
                    Fits(Box(0,0,1920,1040),scale,visible);
                    Fits(Box(-1920,-420,1920,1040),scale,visible);
                    Fits(Box(5,30,1210,728),scale,visible);
                    Fits(Box(-1300,30,1200,720),scale,visible);
                    Fits(Box(0,0,1024,640),scale,visible);
                }
            }
            rejected=false;
            try { Window.Placement(monitor,Box(1,2,400,300),Box(0,10,100,100),1200,720,false); }
            catch (InvalidOperationException) { rejected=true; }
            Assert(rejected);
            rejected=false;
            try { Window.Placement(monitor,monitor,monitor,1200,0,false); }
            catch (InvalidOperationException) { rejected=true; }
            Assert(rejected);
            Assert(Window.HiddenTimeoutMs==12000);
            int polls=0;
            var timer=Stopwatch.StartNew();
            long hiddenAt=Window.UntilHidden(()=>++polls==3,timer).GetAwaiter().GetResult();
            Assert(polls==3 && hiddenAt>=0 && hiddenAt<=timer.ElapsedMilliseconds);
            timer.Stop();
            rejected=false;
            try { Window.UntilHidden(()=>true,timer).GetAwaiter().GetResult(); }
            catch (InvalidOperationException) { rejected=true; }
            Assert(rejected);
            rejected=false;
            timer.Restart();
            try { Window.UntilHidden(()=>throw new InvalidOperationException(),timer).GetAwaiter().GetResult(); }
            catch (InvalidOperationException) { rejected=true; }
            Assert(rejected);
            return checks;
        }
    }
}
'@
Add-Type -TypeDefinition ($source + [Environment]::NewLine + $test)
$count = [Neko.Series.Synthetic.WindowChecks]::Run()
Write-Host "Passed $count synthetic window checks."
