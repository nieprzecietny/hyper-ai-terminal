using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;

namespace HatBridge
{
    /// <summary>One-shot commands that mirror the serve operations, for manual checks. Output: JSON on stdout.</summary>
    internal static class DebugCommands
    {
        public static int Run(Args a)
        {
            ConsoleSession.InstallCtrlHandler();
            var sw = Stopwatch.StartNew();
            object result;
            switch (a.Command)
            {
                case "list-windows":
                    result = Terminal.ListWindows();
                    break;
                case "console-info":
                    result = Ops.ConsoleInfo(RequirePid(a));
                    break;
                case "focus":
                    result = Terminal.Focus(RequirePid(a));
                    break;
                case "send-keys":
                    result = Ops.SendInput(RequirePid(a), new List<object> { Json.Obj("kind", "keys", "keys", a.Positional.Cast<object>().ToList()) });
                    break;
                case "send-text":
                    result = Ops.SendInput(RequirePid(a), new List<object> { Json.Obj("kind", "text", "text", a.Get("text", "")) });
                    break;
                case "send-paste":
                    result = Ops.SendInput(RequirePid(a), new List<object> { Json.Obj("kind", "paste", "text", a.Get("text", "").Replace("\\n", "\n")) });
                    break;
                case "select-tab":
                    Terminal.SelectTab(a.Get("window", null), a.GetInt("index", -1));
                    result = true;
                    break;
                case "focus-window":
                    Terminal.FocusWindow(a.Get("window", null));
                    result = true;
                    break;
                case "cycle-tab":
                    result = Terminal.CycleTab(a.GetInt("delta", 1));
                    break;
                case "cycle-window":
                    result = Terminal.CycleWindow(a.GetInt("delta", 1));
                    break;
                case "open":
                    result = Terminal.Open(a.HasRest ? string.Join(" ", a.Rest) : a.Get("command", ""), a.Get("cwd", null), a.Get("placement", "tab"), a.Get("profile", null), a.Get("title", null));
                    break;
                case "scroll":
                    result = Terminal.Scroll(a.GetInt("pid", 0), a.Get("direction", "up"), a.Get("amount", "line"));
                    break;
                case "global-keys":
                    try { GlobalKeys.Send(a.Positional, a.Get("phase", "tap"), a.GetInt("max-hold-ms", 5000)); }
                    finally { if (a.Get("phase", "tap") == "down") { System.Threading.Thread.Sleep(a.GetInt("hold-ms", 0)); GlobalKeys.ReleaseAll(); } }
                    result = true;
                    break;
                case "is-alive":
                    result = Ops.IsAlive(RequirePid(a));
                    break;
                case "find-processes":
                    result = Ops.FindProcesses(a.Get("name", ""));
                    break;
                case "send-records":
                    {
                        // Raw input records from a JSON file: [{down, vk, scan, ch, state}], for experiments.
                        var list = (List<object>)Json.Parse(System.IO.File.ReadAllText(a.Get("file", "")));
                        var recs = new List<Native.INPUT_RECORD>();
                        foreach (Dictionary<string, object> r in list)
                            recs.Add(new Native.INPUT_RECORD
                            {
                                EventType = Native.KEY_EVENT,
                                bKeyDown = Json.Bool(r, "down", true) ? 1 : 0,
                                wRepeatCount = 1,
                                wVirtualKeyCode = (ushort)Json.Num(r, "vk", 0),
                                wVirtualScanCode = (ushort)Json.Num(r, "scan", 0),
                                UnicodeChar = (char)(int)Json.Num(r, "ch", 0),
                                dwControlKeyState = (uint)Json.Num(r, "state", 0),
                            });
                        result = ConsoleSession.With(RequirePid(a), c => { c.Write(recs); return recs.Count; });
                        break;
                    }
                case "read-screen":
                    result = ConsoleSession.With(RequirePid(a), c => c.ReadScreen());
                    break;
                case "set-title":
                    {
                        string title = a.Get("title", "");
                        result = ConsoleSession.With(RequirePid(a), c => { c.SetTitle(title); return true; });
                        break;
                    }
                case "foreground":
                    {
                        IntPtr fg = Native.GetForegroundWindow();
                        result = Json.Obj("id", Windows.Id(fg), "class", Windows.ClassName(fg), "pid", Windows.ProcessId(fg));
                        break;
                    }
                case "activate":
                    {
                        // Restores a previously recorded foreground window (any class). Used by the live tests.
                        IntPtr h = Windows.ParseId(a.Get("window", null));
                        result = Native.IsWindow(h) && Windows.ForceForeground(h);
                        break;
                    }
                case "minimize":
                    {
                        // Test helper: minimizes a terminal window (the live tests use it on their own window only).
                        IntPtr h = Windows.ParseId(a.Get("window", null));
                        if (!Windows.IsTerminalWindow(h)) throw new BridgeException(BridgeException.TargetNotFound, "not a terminal window");
                        Native.ShowWindow(h, 6 /* SW_MINIMIZE */);
                        result = Native.IsIconic(h);
                        break;
                    }
                case "uia-dump":
                    result = Terminal.DumpUia(Windows.ParseId(a.Get("window", null)), a.GetInt("depth", 6));
                    break;
                default:
                    Console.Error.WriteLine("hat-bridge: unknown command \"" + a.Command + "\" (try: hat-bridge help)");
                    return 2;
            }
            var output = Json.Obj("ok", true, "elapsedMs", (int)sw.ElapsedMilliseconds, "result", result);
            Print(Json.Serialize(output));
            return 0;
        }

        private static bool _stdoutIsConsole;
        private static IntPtr _stdout = IntPtr.Zero;

        public static void Prepare()
        {
            _stdout = Native.GetStdHandle(Native.STD_OUTPUT_HANDLE);
            _stdoutIsConsole = Native.GetFileType(_stdout) == Native.FILE_TYPE_CHAR;
            ConsoleSession.ReattachParent = true;
        }

        /// <summary>
        /// Prints a line. AttachConsole replaces the standard handles, so a redirected stdout is written
        /// through the handle captured at startup, and a console stdout through a fresh CONOUT$.
        /// </summary>
        public static void Print(string line)
        {
            if (_stdout == IntPtr.Zero) Prepare();
            if (!_stdoutIsConsole)
            {
                var bytes = new System.Text.UTF8Encoding(false).GetBytes(line + "\n");
                int written;
                Native.WriteFile(_stdout, bytes, bytes.Length, out written, IntPtr.Zero);
                return;
            }
            IntPtr h = Native.CreateFileW("CONOUT$", Native.GENERIC_READ | Native.GENERIC_WRITE, Native.FILE_SHARE_READ | Native.FILE_SHARE_WRITE, IntPtr.Zero, Native.OPEN_EXISTING, 0, IntPtr.Zero);
            if (h == Native.INVALID_HANDLE_VALUE) return;
            uint w;
            string s = line + "\r\n";
            Native.WriteConsoleW(h, s, (uint)s.Length, out w, IntPtr.Zero);
            Native.CloseHandle(h);
        }

        private static int RequirePid(Args a)
        {
            int pid = a.GetInt("pid", 0);
            if (pid <= 0) throw new BridgeException(BridgeException.BadRequest, "--pid <pid> is required");
            return pid;
        }
    }
}
