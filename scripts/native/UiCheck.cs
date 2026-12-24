// Compiled in memory by ui-check.ps1. No desktop-wide window search,
// focus changes, keyboard hooks, input-queue attachment, or global input.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class NekoNativeUi
{
    private delegate bool Visitor(IntPtr hwnd, IntPtr arg);
    [DllImport("user32.dll")]
    private static extern bool EnumThreadWindows(uint thread, Visitor visit, IntPtr arg);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int capacity);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr key, IntPtr flags);

    private static bool Owned(Process owner, IntPtr hwnd)
    {
        uint pid;
        return hwnd != IntPtr.Zero && !owner.HasExited &&
            GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == owner.Id;
    }

    public static bool Visible(Process owner, IntPtr hwnd)
    {
        if (!Owned(owner, hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd))
            return false;
        var title = new StringBuilder(64);
        GetWindowText(hwnd, title, title.Capacity);
        return title.ToString() == "Neko Next" && Owned(owner, hwnd);
    }

    public static bool Hidden(Process owner, IntPtr hwnd)
    {
        return Owned(owner, hwnd) && !IsWindowVisible(hwnd) && !IsIconic(hwnd);
    }

    public static IntPtr Find(Process owner)
    {
        if (owner.HasExited) throw new InvalidOperationException();
        owner.Refresh();
        IntPtr main = IntPtr.Zero;
        foreach (ProcessThread thread in owner.Threads)
        {
            EnumThreadWindows((uint)thread.Id, (hwnd, ignored) => {
                if (!Visible(owner, hwnd)) return true;
                main = hwnd;
                return false;
            }, IntPtr.Zero);
            if (main != IntPtr.Zero) break;
        }
        return main;
    }

    private static void Press(Process owner, IntPtr hwnd, int key, int scan)
    {
        // The high byte holds the extended flag for VK_NEXT. A key-up may
        // follow window hiding, but never goes to a new owner of the HWND.
        int down = 1 | (scan << 16);
        int up = down | unchecked((int)0xc0000000);
        if (!Visible(owner, hwnd) ||
            !PostMessage(hwnd, 0x0100, new IntPtr(key), new IntPtr(down)) ||
            !Owned(owner, hwnd) ||
            !PostMessage(hwnd, 0x0101, new IntPtr(key), new IntPtr(up)))
            throw new InvalidOperationException();
    }

    public static void Escape(Process owner, IntPtr hwnd)
    {
        Press(owner, hwnd, 0x1b, 0x01);
    }

    public static void Backspace(Process owner, IntPtr hwnd)
    {
        Press(owner, hwnd, 0x08, 0x0e);
    }

    public static void Tab(Process owner, IntPtr hwnd)
    {
        Press(owner, hwnd, 0x09, 0x0f);
    }

    public static void Enter(Process owner, IntPtr hwnd)
    {
        Press(owner, hwnd, 0x0d, 0x1c);
    }

    public static void PageDown(Process owner, IntPtr hwnd)
    {
        Press(owner, hwnd, 0x22, 0x151);
    }
}
