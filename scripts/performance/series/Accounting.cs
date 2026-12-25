// A fresh unnamed accounting job for the one client launched by Series.ps1.
// No limits, process termination, debugging or exports of identifiers. The
// fixture server, sampler, launcher of a second instance and UIA stay outside.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace Neko.Series {
    public sealed class Accounting : IDisposable {
        [StructLayout(LayoutKind.Sequential)]
        struct Basic {
            public long User, Kernel, PeriodUser, PeriodKernel;
            public uint Faults, Created, Active, Terminated;
        }

        [DllImport("kernel32", ExactSpelling=true)]
        static extern SafeFileHandle CreateJobObjectW(IntPtr attributes, IntPtr name);
        [DllImport("kernel32")]
        static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeProcessHandle client);
        [DllImport("kernel32", EntryPoint="QueryInformationJobObject")]
        static extern bool Totals(SafeFileHandle job, int kind, out Basic info, int size, out int used);
        [DllImport("kernel32", EntryPoint="QueryInformationJobObject")]
        static extern bool List(SafeFileHandle job, int kind, [Out] long[] info, int size, out int used);

        readonly SafeFileHandle job;
        // x64 JOBOBJECT_BASIC_PROCESS_ID_LIST = DWORD, DWORD, ULONG_PTR[...].
        // Only the counters and the set comparison can be serialized.
        readonly long[] buffer = new long[257];
        readonly HashSet<long> members = new HashSet<long>();

        public Accounting() {
            if (IntPtr.Size != 8) throw new PlatformNotSupportedException();
            job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
            if (job.IsInvalid) throw new InvalidOperationException("Accounting unavailable");
        }
        public void Attach(Process client) {
            if (!AssignProcessToJobObject(job, client.SafeHandle))
                throw new InvalidOperationException("Accounting attachment failed");
        }
        public long[] Read(Stopwatch clock) {
            members.Clear();
            if (!Totals(job, 1, out Basic value, Marshal.SizeOf<Basic>(), out int used)
                || used != Marshal.SizeOf<Basic>() || value.User < 0 || value.Kernel < 0
                || value.Created < value.Active || value.Created == 0)
                throw new InvalidOperationException("Accounting read failed");
            long at = clock.Elapsed.Ticks;
            if (!List(job, 3, buffer, sizeof(long) * buffer.Length, out int bytes))
                throw new InvalidOperationException("Accounting inventory failed");
            long count = buffer[0] >> 32;
            if (count < 0 || count >= buffer.Length || (uint)buffer[0] != count
                || bytes < sizeof(long) * (count + 1))
                throw new InvalidOperationException("Incomplete accounting inventory");
            for (int n = 1; n <= count; n++) {
                if (buffer[n] <= 0 || !members.Add(buffer[n]))
                    throw new InvalidOperationException("Invalid accounting inventory");
            }
            return new long[] { at, checked(value.User + value.Kernel), value.Created, value.Active };
        }
        public bool Matches(long[] owned) {
            return members.Count == owned.Length && members.SetEquals(owned);
        }
        public void Dispose() => job.Dispose();
    }
}
