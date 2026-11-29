using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using static HatBridge.Native;

namespace HatBridge
{
    /// <summary>
    /// Short-lived attachment to another process's console. A process can be attached to one console
    /// at a time, so every attachment goes through <see cref="Lock"/>. The bridge never stays attached
    /// longer than one operation.
    /// </summary>
    internal static class ConsoleSession
    {
        public static readonly object Lock = new object();
        /// <summary>Pid whose console is attached right now, 0 when detached. Read by the watchdog.</summary>
        public static volatile int AttachedPid;
        /// <summary>Native thread id of the thread that holds the attachment.</summary>
        public static volatile uint OwnerThreadId;
        /// <summary>Debug commands: return to the parent's console after each operation so output still works.</summary>
        public static bool ReattachParent;

        private static ConsoleCtrlHandler _handler;

        /// <summary>
        /// Ignore Ctrl+C and Ctrl+Break: while attached, a Ctrl+C typed in the target console is
        /// delivered to every attached process, the bridge included.
        /// </summary>
        public static void InstallCtrlHandler()
        {
            if (_handler != null) return;
            _handler = type =>
            {
                // 0 = CTRL_C, 1 = CTRL_BREAK: swallow. 2 = CLOSE, 5 = LOGOFF, 6 = SHUTDOWN: also return true;
                // a close of the console we are briefly attached to may still terminate us (the hub restarts us).
                if (type == 2 && AttachedPid == 0) return false;
                return true;
            };
            SetConsoleCtrlHandler(_handler, true);
        }

        public sealed class Attached
        {
            public int Pid;
            public IntPtr Input = INVALID_HANDLE_VALUE;
            public IntPtr Output = INVALID_HANDLE_VALUE;

            public IntPtr RequireInput()
            {
                if (Input == INVALID_HANDLE_VALUE)
                {
                    Input = CreateFileW("CONIN$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
                    if (Input == INVALID_HANDLE_VALUE)
                        throw new BridgeException(BridgeException.Failed, "Cannot open the console input of pid " + Pid + " (error " + System.Runtime.InteropServices.Marshal.GetLastWin32Error() + ")");
                }
                return Input;
            }

            public IntPtr RequireOutput()
            {
                if (Output == INVALID_HANDLE_VALUE)
                {
                    Output = CreateFileW("CONOUT$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
                    if (Output == INVALID_HANDLE_VALUE)
                        throw new BridgeException(BridgeException.Failed, "Cannot open the console output of pid " + Pid + " (error " + System.Runtime.InteropServices.Marshal.GetLastWin32Error() + ")");
                }
                return Output;
            }

            public string GetTitle()
            {
                var sb = new StringBuilder(4096);
                uint n = GetConsoleTitleW(sb, (uint)sb.Capacity);
                return n == 0 ? "" : sb.ToString();
            }

            public void SetTitle(string title)
            {
                if (!SetConsoleTitleW(title))
                    throw new BridgeException(BridgeException.Failed, "SetConsoleTitle failed (error " + System.Runtime.InteropServices.Marshal.GetLastWin32Error() + ")");
            }

            public IntPtr ConsoleWindow() => GetConsoleWindow();

            /// <summary>The visible rows of the console screen buffer, right-trimmed.</summary>
            public List<string> ReadScreen()
            {
                IntPtr h = RequireOutput();
                CONSOLE_SCREEN_BUFFER_INFO info;
                if (!GetConsoleScreenBufferInfo(h, out info))
                    throw new BridgeException(BridgeException.Failed, "GetConsoleScreenBufferInfo failed (error " + System.Runtime.InteropServices.Marshal.GetLastWin32Error() + ")");
                int width = info.dwSize.X;
                var rows = new List<string>();
                var buf = new char[width];
                for (int y = info.srWindow.Top; y <= info.srWindow.Bottom; y++)
                {
                    uint read;
                    if (!ReadConsoleOutputCharacterW(h, buf, (uint)width, new COORD { X = 0, Y = (short)y }, out read)) break;
                    rows.Add(new string(buf, 0, (int)read).TrimEnd());
                }
                return rows;
            }

            public int[] ProcessList()
            {
                var list = new uint[64];
                uint n = GetConsoleProcessList(list, (uint)list.Length);
                if (n > list.Length) { list = new uint[n + 8]; n = GetConsoleProcessList(list, (uint)list.Length); }
                var result = new List<int>();
                for (int i = 0; i < n && i < list.Length; i++) result.Add((int)list[i]);
                return result.ToArray();
            }

            public void Write(List<INPUT_RECORD> records)
            {
                IntPtr h = RequireInput();
                var all = records.ToArray();
                int offset = 0;
                const int chunk = 512;
                while (offset < all.Length)
                {
                    int count = Math.Min(chunk, all.Length - offset);
                    INPUT_RECORD[] part;
                    if (offset == 0 && count == all.Length) part = all;
                    else { part = new INPUT_RECORD[count]; Array.Copy(all, offset, part, 0, count); }
                    uint written;
                    if (!WriteConsoleInputW(h, part, (uint)count, out written))
                        throw new BridgeException(BridgeException.Failed, "WriteConsoleInput failed (error " + System.Runtime.InteropServices.Marshal.GetLastWin32Error() + ")");
                    if (written == 0) throw new BridgeException(BridgeException.Failed, "WriteConsoleInput wrote nothing");
                    offset += (int)written;
                }
            }
        }

        /// <summary>Runs <paramref name="fn"/> while attached to the console of <paramref name="pid"/>.</summary>
        public static T With<T>(int pid, Func<Attached, T> fn)
        {
            if (pid <= 0) throw new BridgeException(BridgeException.BadRequest, "Invalid pid " + pid);
            if (pid == Process.GetCurrentProcess().Id) throw new BridgeException(BridgeException.BadRequest, "Refusing to attach to the bridge itself");
            lock (Lock)
            {
                FreeConsole();
                if (!AttachConsole(pid))
                {
                    int err = System.Runtime.InteropServices.Marshal.GetLastWin32Error();
                    throw MapAttachError(pid, err);
                }
                AttachedPid = pid;
                OwnerThreadId = GetCurrentThreadId();
                var a = new Attached { Pid = pid };
                try
                {
                    return fn(a);
                }
                finally
                {
                    if (a.Input != INVALID_HANDLE_VALUE) CloseHandle(a.Input);
                    if (a.Output != INVALID_HANDLE_VALUE) CloseHandle(a.Output);
                    FreeConsole();
                    AttachedPid = 0;
                    if (ReattachParent) AttachConsole(-1);
                }
            }
        }

        private static BridgeException MapAttachError(int pid, int err)
        {
            // An exited process can linger while handles to it are open; it has no console any more.
            if (!ProcessInfo.IsAlive(pid)) return new BridgeException(BridgeException.TargetNotFound, "Process " + pid + " does not exist");
            switch (err)
            {
                case ERROR_INVALID_PARAMETER:
                    return new BridgeException(BridgeException.TargetNotFound, "Process " + pid + " does not exist");
                case ERROR_INVALID_HANDLE:
                case ERROR_GEN_FAILURE:
                    if (!ProcessInfo.IsAlive(pid)) return new BridgeException(BridgeException.TargetNotFound, "Process " + pid + " does not exist");
                    return new BridgeException(BridgeException.TargetNotFound, "Process " + pid + " has no console");
                case ERROR_ACCESS_DENIED:
                    if (ProcessInfo.IsElevated(pid) == true)
                        return new BridgeException(BridgeException.AccessDenied, "Process " + pid + " runs elevated; the bridge cannot reach its console");
                    return new BridgeException(BridgeException.AccessDenied, "Access to the console of process " + pid + " was denied");
                default:
                    if (!ProcessInfo.IsAlive(pid)) return new BridgeException(BridgeException.TargetNotFound, "Process " + pid + " does not exist");
                    return new BridgeException(BridgeException.Failed, "AttachConsole(" + pid + ") failed with error " + err);
            }
        }
    }

    /// <summary>Builds console input records that look like real key presses.</summary>
    internal static class InputRecords
    {
        private const ushort VK_SHIFT = 0x10, VK_CONTROL = 0x11, VK_MENU = 0x12;

        private static INPUT_RECORD Key(bool down, ushort vk, ushort scan, char ch, uint state)
        {
            return new INPUT_RECORD
            {
                EventType = KEY_EVENT,
                bKeyDown = down ? 1 : 0,
                wRepeatCount = 1,
                wVirtualKeyCode = vk,
                wVirtualScanCode = scan,
                UnicodeChar = ch,
                dwControlKeyState = state,
            };
        }

        public static void AddChord(List<INPUT_RECORD> list, KeyChord k)
        {
            if (k.IsModifierOnly) throw new BridgeException(BridgeException.NotSupported, "\"" + k + "\" is a modifier-only chord; it is valid for global key input only");
            if (k.Win) throw new BridgeException(BridgeException.NotSupported, "The win modifier cannot be typed into a console; use global keys");
            if (k.Char != null && k.Char.Length == 2)
            {
                // A character outside the BMP: modifiers cannot apply, type the pair.
                if (k.Ctrl || k.Alt) throw new BridgeException(BridgeException.NotSupported, "Modifiers cannot be combined with \"" + k.Char + "\"");
                AddText(list, k.Char);
                return;
            }
            var r = k.Resolve();
            bool shift = k.Shift || (k.Char != null && r.LayoutShift && !k.Ctrl);
            uint state = 0;
            ushort shiftScan = (ushort)MapVirtualKeyW(VK_SHIFT, MAPVK_VK_TO_VSC);
            ushort ctrlScan = (ushort)MapVirtualKeyW(VK_CONTROL, MAPVK_VK_TO_VSC);
            ushort altScan = (ushort)MapVirtualKeyW(VK_MENU, MAPVK_VK_TO_VSC);
            if (k.Ctrl) { state |= LEFT_CTRL_PRESSED; list.Add(Key(true, VK_CONTROL, ctrlScan, '\0', state)); }
            if (k.Alt) { state |= LEFT_ALT_PRESSED; list.Add(Key(true, VK_MENU, altScan, '\0', state)); }
            if (shift) { state |= SHIFT_PRESSED; list.Add(Key(true, VK_SHIFT, shiftScan, '\0', state)); }
            uint keyState = state | (r.Extended ? ENHANCED_KEY : 0);
            list.Add(Key(true, r.Vk, r.Scan, r.Ch, keyState));
            list.Add(Key(false, r.Vk, r.Scan, r.Ch, keyState));
            if (shift) { state &= ~SHIFT_PRESSED; list.Add(Key(false, VK_SHIFT, shiftScan, '\0', state)); }
            if (k.Alt) { state &= ~LEFT_ALT_PRESSED; list.Add(Key(false, VK_MENU, altScan, '\0', state)); }
            if (k.Ctrl) { state &= ~LEFT_CTRL_PRESSED; list.Add(Key(false, VK_CONTROL, ctrlScan, '\0', state)); }
        }

        /// <summary>
        /// Text as characters. Characters the layout produces with at most Shift carry their virtual key and
        /// scan code; everything else (and every surrogate half) is sent like VK_PACKET input with VK 0.
        /// </summary>
        public static void AddText(List<INPUT_RECORD> list, string text)
        {
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                ushort vk = 0, scan = 0;
                uint state = 0;
                if (!char.IsSurrogate(c))
                {
                    short s = VkKeyScanW(c);
                    int v = s & 0xFF;
                    int mods = (s >> 8) & 0xFF;
                    if (s != -1 && v != 0xFF && (mods & ~1) == 0)
                    {
                        vk = (ushort)v;
                        scan = (ushort)MapVirtualKeyW(vk, MAPVK_VK_TO_VSC);
                        if ((mods & 1) != 0) state |= SHIFT_PRESSED;
                    }
                }
                list.Add(Key(true, vk, scan, c, state));
                list.Add(Key(false, vk, scan, c, state));
            }
        }

        /// <summary>Bracketed paste: ESC[200~ text ESC[201~, line breaks normalised to CR as terminals send them.</summary>
        public static void AddPaste(List<INPUT_RECORD> list, string text)
        {
            string normalized = text.Replace("\r\n", "\r").Replace('\n', '\r');
            // Strip any embedded end marker so the pasted text cannot terminate the paste early.
            normalized = normalized.Replace("\x1b[201~", "");
            AddText(list, "\x1b[200~");
            AddText(list, normalized);
            AddText(list, "\x1b[201~");
        }
    }
}
