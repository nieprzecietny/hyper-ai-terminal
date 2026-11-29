using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Threading;
using static HatBridge.Native;

namespace HatBridge
{
    /// <summary>Top-level window helpers: Windows Terminal window enumeration and reliable foreground activation.</summary>
    internal static class Windows
    {
        public const string TerminalClass = "CASCADIA_HOSTING_WINDOW_CLASS";
        public const string ConhostClass = "ConsoleWindowClass";
        public const string PseudoConsoleClass = "PseudoConsoleWindow";

        public static string Id(IntPtr hwnd) => hwnd == IntPtr.Zero ? null : "0x" + hwnd.ToInt64().ToString("X", CultureInfo.InvariantCulture);

        public static IntPtr ParseId(string id)
        {
            if (string.IsNullOrEmpty(id)) throw new BridgeException(BridgeException.BadRequest, "windowId is required");
            string s = id.StartsWith("0x", StringComparison.OrdinalIgnoreCase) ? id.Substring(2) : id;
            long v;
            if (!long.TryParse(s, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out v) || v == 0)
                throw new BridgeException(BridgeException.BadRequest, "Invalid windowId \"" + id + "\"");
            return new IntPtr(v);
        }

        public static string ClassName(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return null;
            var sb = new StringBuilder(256);
            return GetClassNameW(hwnd, sb, sb.Capacity) > 0 ? sb.ToString() : null;
        }

        public static string Title(IntPtr hwnd)
        {
            int len = GetWindowTextLengthW(hwnd);
            var sb = new StringBuilder(Math.Max(len + 2, 64));
            GetWindowTextW(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        public static bool IsTerminalWindow(IntPtr hwnd) => hwnd != IntPtr.Zero && IsWindow(hwnd) && ClassName(hwnd) == TerminalClass;

        /// <summary>Visible Windows Terminal windows in z-order, most recently active first.</summary>
        public static List<IntPtr> TerminalWindowsByZOrder()
        {
            var list = new List<IntPtr>();
            EnumWindowsProc cb = (h, l) =>
            {
                if (IsWindowVisible(h) && ClassName(h) == TerminalClass) list.Add(h);
                return true;
            };
            EnumWindows(cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            return list;
        }

        /// <summary>Same windows in a stable order (by handle), used for cycling and listing.</summary>
        public static List<IntPtr> TerminalWindowsStable()
        {
            var list = TerminalWindowsByZOrder();
            list.Sort((a, b) => a.ToInt64().CompareTo(b.ToInt64()));
            return list;
        }

        /// <summary>The foreground terminal window, else the most recently active one, else zero.</summary>
        public static IntPtr CurrentTerminalWindow()
        {
            IntPtr fg = GetForegroundWindow();
            if (IsTerminalWindow(fg)) return fg;
            var z = TerminalWindowsByZOrder();
            return z.Count > 0 ? z[0] : IntPtr.Zero;
        }

        public static int ProcessId(IntPtr hwnd)
        {
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            return (int)pid;
        }

        public static bool IsElevatedWindow(IntPtr hwnd)
        {
            int pid = ProcessId(hwnd);
            if (pid == 0) return false;
            var e = ProcessInfo.IsElevated(pid);
            return e == true && !ProcessInfo.IsSelfElevated();
        }

        /// <summary>
        /// Brings a window to the foreground despite the foreground lock: restore if minimized, then
        /// SetForegroundWindow, then the same with the foreground thread's input attached, then
        /// SwitchToThisWindow. Never synthesizes key presses. Returns whether the window ended up in front.
        /// </summary>
        public static bool ForceForeground(IntPtr hwnd)
        {
            if (!IsWindow(hwnd)) throw new BridgeException(BridgeException.TargetNotFound, "The window no longer exists");
            if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
            if (GetForegroundWindow() == hwnd) return true;

            SetForegroundWindow(hwnd);
            if (WaitForeground(hwnd, 60)) return true;

            IntPtr fg = GetForegroundWindow();
            uint dummy;
            uint fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, out dummy);
            uint self = GetCurrentThreadId();
            bool attached = fgThread != 0 && fgThread != self && AttachThreadInput(self, fgThread, true);
            try
            {
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
            finally
            {
                if (attached) AttachThreadInput(self, fgThread, false);
            }
            if (WaitForeground(hwnd, 100)) return true;

            SwitchToThisWindow(hwnd, true);
            return WaitForeground(hwnd, 200);
        }

        private static bool WaitForeground(IntPtr hwnd, int ms)
        {
            var sw = Stopwatch.StartNew();
            while (true)
            {
                if (GetForegroundWindow() == hwnd) return true;
                if (sw.ElapsedMilliseconds >= ms) return false;
                Thread.Sleep(10);
            }
        }
    }
}
