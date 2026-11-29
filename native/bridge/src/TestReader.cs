using System;
using System.IO;
using System.Text;
using System.Threading;
using static HatBridge.Native;

namespace HatBridge
{
    /// <summary>
    /// `hat-bridge readkeys`: a test program that reads its own console and logs what arrives, one JSON
    /// object per line, to a file. Used by the live tests and for manual checks; never used in production.
    ///
    ///   --mode classic    ReadConsoleInputW, VT input off (classic key records)
    ///   --mode vtrecords  ReadConsoleInputW with ENABLE_VIRTUAL_TERMINAL_INPUT (what libuv raw VT mode sees)
    ///   --mode vt         ReadConsoleW (ReadFile) with ENABLE_VIRTUAL_TERMINAL_INPUT, raw characters
    ///   --mode line       ReadConsoleW in cooked line mode (classic line readers such as cmd's set /p)
    /// Exits after --seconds (default 120) or when the text "~~quit~~" has been received.
    /// </summary>
    internal static class TestReader
    {
        public static int Run(Args a)
        {
            string mode = a.Get("mode", "classic");
            string outPath = a.Get("out", null);
            int seconds = a.GetInt("seconds", 120);
            string title = a.Get("title", null);
            if (outPath == null) { Console.Error.WriteLine("readkeys: --out <file> is required"); return 2; }

            ConsoleSession.InstallCtrlHandler();
            IntPtr hin = CreateFileW("CONIN$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
            IntPtr hout = CreateFileW("CONOUT$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
            if (title != null) SetConsoleTitleW(title);

            uint inMode = mode == "line"
                ? ENABLE_PROCESSED_INPUT | ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT | ENABLE_EXTENDED_FLAGS
                : mode == "classic"
                    ? ENABLE_EXTENDED_FLAGS
                    : ENABLE_VIRTUAL_TERMINAL_INPUT | ENABLE_EXTENDED_FLAGS;
            SetConsoleMode(hin, inMode);
            uint outMode;
            if (GetConsoleMode(hout, out outMode)) SetConsoleMode(hout, outMode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);

            var log = new StreamWriter(new FileStream(outPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false)) { AutoFlush = true };
            int self = System.Diagnostics.Process.GetCurrentProcess().Id;
            log.WriteLine(Json.Serialize(Json.Obj("event", "ready", "pid", self, "mode", mode, "cwd", Environment.CurrentDirectory)));
            Say(hout, "hat-bridge readkeys pid=" + self + " mode=" + mode + "\r\n");

            var deadline = DateTime.UtcNow.AddSeconds(seconds);
            var watchdog = new Thread(() =>
            {
                while (DateTime.UtcNow < deadline) Thread.Sleep(200);
                log.WriteLine(Json.Serialize(Json.Obj("event", "exit", "reason", "timeout")));
                TerminateProcess(GetCurrentProcess(), 0);
            }) { IsBackground = true };
            watchdog.Start();

            var recent = new StringBuilder();
            while (true)
            {
                if (mode == "classic" || mode == "vtrecords")
                {
                    var recs = new INPUT_RECORD[64];
                    uint n;
                    if (!ReadConsoleInputW(hin, recs, (uint)recs.Length, out n)) break;
                    for (int i = 0; i < n; i++)
                    {
                        var r = recs[i];
                        if (r.EventType != KEY_EVENT) continue;
                        log.WriteLine(Json.Serialize(Json.Obj(
                            "event", "key", "down", r.bKeyDown != 0, "vk", (int)r.wVirtualKeyCode, "scan", (int)r.wVirtualScanCode,
                            "ch", (int)r.UnicodeChar, "state", (long)r.dwControlKeyState, "repeat", (int)r.wRepeatCount)));
                        if (r.bKeyDown != 0)
                        {
                            Say(hout, "key vk=0x" + ((int)r.wVirtualKeyCode).ToString("X2") + " ch=" + ((int)r.UnicodeChar).ToString("X4") + " state=0x" + r.dwControlKeyState.ToString("X") + "\r\n");
                            if (r.UnicodeChar != 0) recent.Append(r.UnicodeChar);
                        }
                    }
                }
                else
                {
                    var buf = new char[512];
                    uint n;
                    if (!ReadConsoleW(hin, buf, (uint)buf.Length, out n, IntPtr.Zero)) break;
                    string s = new string(buf, 0, (int)n);
                    log.WriteLine(Json.Serialize(Json.Obj("event", "chars", "text", s)));
                    Say(hout, "chars " + Escape(s) + "\r\n");
                    recent.Append(s);
                }
                if (recent.Length > 4096) recent.Remove(0, recent.Length - 64);
                if (recent.ToString().Contains("~~quit~~"))
                {
                    log.WriteLine(Json.Serialize(Json.Obj("event", "exit", "reason", "quit")));
                    break;
                }
            }
            return 0;
        }

        private static void Say(IntPtr hout, string s)
        {
            uint w;
            WriteConsoleW(hout, s, (uint)s.Length, out w, IntPtr.Zero);
        }

        private static string Escape(string s)
        {
            var sb = new StringBuilder();
            foreach (char c in s)
            {
                if (c < 0x20 || c == 0x7f) sb.Append("\\x").Append(((int)c).ToString("x2"));
                else sb.Append(c);
            }
            return sb.ToString();
        }
    }
}
