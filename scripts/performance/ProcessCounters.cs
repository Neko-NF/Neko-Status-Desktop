// PowerShell Add-Type helper. One PDH query, English counter paths even on localized Windows.
// Only snapshot-local instance names are used here. They must never reach the result files.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace Neko.Bench {
    public sealed class ProcessCounters : IDisposable {
        static readonly string[] Fields = {
            "ID Process", "Creating Process ID", "Elapsed Time", "Working Set - Private",
            "Private Bytes", "Thread Count", "Handle Count", "% Processor Time"
        };

        // PDH_RAW_COUNTER + PDH_RAW_COUNTER_ITEM_W. FILETIME is two 32-bit fields.
        [StructLayout(LayoutKind.Sequential)]
        struct Value {
            public uint Status, TimeLow, TimeHigh;
            public long First, Second;
            public uint MultiCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct Item {
            public IntPtr Name;
            public Value Raw;
        }

        [DllImport("pdh.dll", ExactSpelling = true)]
        static extern uint PdhOpenQueryW(IntPtr source, UIntPtr userData, out IntPtr query);
        [DllImport("pdh.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
        static extern uint PdhAddEnglishCounterW(IntPtr query, string path, UIntPtr userData, out IntPtr counter);
        [DllImport("pdh.dll", ExactSpelling = true)]
        static extern uint PdhCollectQueryData(IntPtr query);
        [DllImport("pdh.dll", ExactSpelling = true)]
        static extern uint PdhGetRawCounterArrayW(IntPtr counter, ref uint size, out uint count, IntPtr buffer);
        [DllImport("pdh.dll", ExactSpelling = true)]
        static extern uint PdhCloseQuery(IntPtr query);

        const uint MoreData = 0x800007D2;
        IntPtr query;
        readonly IntPtr[] counters = new IntPtr[Fields.Length];
        // Process V2 distinguishes simultaneous instances by PID. Do not change
        // the machine's PerfProc registry settings to obtain unique names.
        public string CounterSet { get; } =
            OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000) ? "Process V2" : "Process";

        static void Check(uint status, string step) {
            if (status != 0) throw new InvalidOperationException($"PDH {step} 0x{status:X8}");
        }

        public ProcessCounters() {
            if (!OperatingSystem.IsWindows() || IntPtr.Size != 8 || Marshal.SizeOf<Item>() != 48)
                throw new PlatformNotSupportedException("64-bit Windows required");
            Check(PdhOpenQueryW(IntPtr.Zero, UIntPtr.Zero, out query), "open");
            try {
                for (int i = 0; i < Fields.Length; i++)
                    Check(PdhAddEnglishCounterW(query, @"\" + CounterSet + @"(*)\" + Fields[i], UIntPtr.Zero, out counters[i]), $"register column {i}");
            } catch {
                Dispose();
                throw;
            }
        }

        public void Dispose() {
            if (query != IntPtr.Zero) {
                PdhCloseQuery(query);
                query = IntPtr.Zero;
            }
        }

        static Dictionary<string, Value> ReadColumn(IntPtr counter) {
            uint size = 0;
            uint status = PdhGetRawCounterArrayW(counter, ref size, out uint count, IntPtr.Zero);
            if (status != MoreData || size == 0 || size > 64 * 1024 * 1024)
                throw new InvalidOperationException($"PDH buffer size query failed 0x{status:X8}");
            var values = new Dictionary<string, Value>(StringComparer.Ordinal);
            var pointer = Marshal.AllocHGlobal((int)size);
            try {
                // Do not retry an individual column against a newer sample. Discard the tick.
                uint capacity = size;
                Check(PdhGetRawCounterArrayW(counter, ref size, out count, pointer), "read column");
                int stride = Marshal.SizeOf<Item>();
                if ((long)count * stride > capacity) throw new InvalidOperationException("Invalid PDH count");
                for (int i = 0; i < count; i++) {
                    var item = Marshal.PtrToStructure<Item>(IntPtr.Add(pointer, i * stride));
                    string name = Marshal.PtrToStringUni(item.Name);
                    if (name == "_Total") continue;
                    if (string.IsNullOrEmpty(name))
                        throw new InvalidOperationException("Empty PDH instance");
                    if (!values.TryAdd(name, item.Raw))
                        throw new InvalidOperationException("Duplicate PDH instance");
                }
            } finally {
                Marshal.FreeHGlobal(pointer);
            }
            return values;
        }

        public sealed class Row {
            public long Id, Parent, Start, PrivateWorkingSet, PrivateBytes, Threads, Handles, CpuTime, Clock;
            public string Instance;
        }

        public Row[] Read() {
            Check(PdhCollectQueryData(query), "collect");
            var columns = Array.ConvertAll(counters, ReadColumn);
            var rows = new List<Row>();
            foreach (var pair in columns[0]) {
                if (pair.Value.First <= 0) continue;  // Idle
                string key = pair.Key;
                // A protected non-target process should not invalidate data for the app.
                // The PowerShell projection rejects a sentinel on any attributed row.
                bool valid = Array.TrueForAll(columns, col =>
                    col.TryGetValue(key, out Value value) && value.Status <= 1);
                if (!valid) {
                    rows.Add(new Row {
                        Instance = key, Id = pair.Value.First,
                        Parent = columns[1].TryGetValue(key, out Value parent) ? parent.First : 0,
                        Start = columns[2].TryGetValue(key, out Value start) ? start.First : 0,
                        PrivateWorkingSet = -1
                    });
                    continue;
                }
                // The raw Elapsed Time numerator is the process start tick. The raw
                // % Processor Time numerator and denominator both use 100 ns units.
                rows.Add(new Row {
                    Instance = key, Id = pair.Value.First, Parent = columns[1][key].First,
                    Start = columns[2][key].First, PrivateWorkingSet = columns[3][key].First,
                    PrivateBytes = columns[4][key].First, Threads = columns[5][key].First,
                    Handles = columns[6][key].First, CpuTime = columns[7][key].First,
                    Clock = columns[7][key].Second
                });
            }
            return rows.ToArray();
        }
    }
}
