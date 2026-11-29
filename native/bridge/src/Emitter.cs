using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using static HatBridge.Native;

namespace HatBridge
{
    /// <summary>
    /// `emit` and `statusline` (ARCHITECTURE.md 5.2). They run as Claude Code hooks: never print (except the
    /// reply with --wait, and the relayed status line), never fail, never hang. A watchdog terminates the
    /// process when the time budget is spent.
    /// </summary>
    internal static class Emitter
    {
        private const int ConnectTimeoutMs = 150;
        private const int BaseBudgetMs = 2000;
        private const int MaxLineBytes = 8 * 1024 * 1024;
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, false);

        // ------------------------------------------------------------------ emit
        public static int RunEmit(string[] argv)
        {
            int exitCode = 0;
            try
            {
                SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
                AppDomain.CurrentDomain.UnhandledException += (s, e) => TerminateProcess(GetCurrentProcess(), 0);
                var a = new Args(argv);
                int wait = Math.Max(0, Math.Min(a.GetInt("wait", 0), 60000));
                StartWatchdog(BaseBudgetMs + wait, 0);

                string agent = a.Get("agent", "unknown");
                string kind = a.Get("kind", "hook");
                byte[] payload;
                string arg = a.Get("payload-arg", null);
                if (arg != null) payload = Utf8.GetBytes(arg);
                else payload = ReadStdin();

                byte[] line = BuildEnvelope(agent, kind, payload);
                if (line == null) return 0;
                string reply = Send(PipeName.Resolve(a.Get("pipe", null)), line, wait);
                if (wait > 0 && reply != null) PrintReplyStdout(reply);
            }
            catch
            {
                // Swallow everything: the agent must never see an error from the emitter.
            }
            return exitCode;
        }

        // ------------------------------------------------------------------ statusline
        public static int RunStatusline(string[] argv)
        {
            try
            {
                SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
                AppDomain.CurrentDomain.UnhandledException += (s, e) => TerminateProcess(GetCurrentProcess(), 1);
                var a = new Args(argv);
                byte[] input = ReadStdin();
                string agent = a.Get("agent", "unknown");
                string pipe = PipeName.Resolve(a.Get("pipe", null));

                var forward = new Thread(() =>
                {
                    try
                    {
                        byte[] line = BuildEnvelope(agent, "statusline", input);
                        if (line != null) Send(pipe, line, 0);
                    }
                    catch { }
                }) { IsBackground = true };
                forward.Start();

                int code = 0;
                if (a.Rest.Count > 0) code = RunOriginal(a.Rest, input);
                forward.Join(500);
                return code;
            }
            catch
            {
                return 1;
            }
        }

        private static int RunOriginal(List<string> rest, byte[] input)
        {
            ProcessStartInfo psi;
            try { psi = CommandResolver.Build(rest); }
            catch { return 1; }
            if (psi == null) return 1;
            psi.UseShellExecute = false;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = false;
            psi.CreateNoWindow = false;
            Process p;
            try { p = Process.Start(psi); }
            catch { return 1; }
            var stdout = Console.OpenStandardOutput();
            var pump = new Thread(() =>
            {
                try { p.StandardOutput.BaseStream.CopyTo(stdout); stdout.Flush(); }
                catch { }
            }) { IsBackground = true };
            pump.Start();
            try
            {
                p.StandardInput.BaseStream.Write(input, 0, input.Length);
                p.StandardInput.Close();
            }
            catch { }
            p.WaitForExit();
            pump.Join(2000);
            return p.ExitCode;
        }

        // ------------------------------------------------------------------ shared
        private static void StartWatchdog(int ms, uint code)
        {
            var t = new Thread(() =>
            {
                Thread.Sleep(ms);
                TerminateProcess(GetCurrentProcess(), code);
            }) { IsBackground = true, Priority = ThreadPriority.AboveNormal };
            t.Start();
        }

        private static byte[] ReadStdin()
        {
            IntPtr h = GetStdHandle(STD_INPUT_HANDLE);
            if (h == IntPtr.Zero || h == INVALID_HANDLE_VALUE) return new byte[0];
            uint type = GetFileType(h);
            // An interactive console has no payload: reading it would block until the user types.
            if (type == FILE_TYPE_CHAR || type == 0) return new byte[0];
            var ms = new MemoryStream();
            var buf = new byte[65536];
            while (true)
            {
                int n;
                if (!ReadFile(h, buf, buf.Length, out n, IntPtr.Zero) || n == 0) break;
                ms.Write(buf, 0, n);
                if (ms.Length > MaxLineBytes) break;
            }
            return ms.ToArray();
        }

        /// <summary>The envelope line (UTF-8, ending in \n), or null when it would exceed the hub's line limit.</summary>
        internal static byte[] BuildEnvelope(string agent, string kind, byte[] payload)
        {
            int start = 0, end = payload.Length;
            if (end >= 3 && payload[0] == 0xEF && payload[1] == 0xBB && payload[2] == 0xBF) start = 3;
            for (int i = start; i < end; i++) if (payload[i] == 0x0D || payload[i] == 0x0A) payload[i] = 0x20;
            while (start < end && (payload[start] == 0x20 || payload[start] == 0x09)) start++;
            while (end > start && (payload[end - 1] == 0x20 || payload[end - 1] == 0x09)) end--;

            var head = new StringBuilder(512);
            head.Append("{\"v\":1,\"agent\":");
            Json.WriteString(head, agent);
            head.Append(",\"kind\":");
            Json.WriteString(head, kind);
            head.Append(",\"at\":").Append(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture));
            head.Append(",\"payload\":");

            byte[] payloadBytes;
            int payloadStart, payloadLen;
            if (end == start) { payloadBytes = Utf8.GetBytes("null"); payloadStart = 0; payloadLen = payloadBytes.Length; }
            else if (JsonValidator.IsValid(payload, start, end)) { payloadBytes = payload; payloadStart = start; payloadLen = end - start; }
            else
            {
                // Not JSON: keep it, as a string, rather than corrupt the line.
                var s = new StringBuilder();
                Json.WriteString(s, Utf8.GetString(payload, start, end - start));
                payloadBytes = Utf8.GetBytes(s.ToString());
                payloadStart = 0;
                payloadLen = payloadBytes.Length;
            }

            var tail = new StringBuilder(512);
            tail.Append(",\"env\":{");
            bool first = true;
            AppendEnv(tail, "wtSession", "WT_SESSION", ref first);
            AppendEnv(tail, "wtProfileId", "WT_PROFILE_ID", ref first);
            AppendEnv(tail, "termProgram", "TERM_PROGRAM", ref first);
            tail.Append("},\"process\":{\"emitterPid\":");
            int self = Process.GetCurrentProcess().Id;
            tail.Append(self.ToString(CultureInfo.InvariantCulture));
            tail.Append(",\"ancestors\":[");
            try
            {
                var anc = ProcessInfo.Ancestors(self, 8);
                for (int i = 0; i < anc.Count; i++)
                {
                    if (i > 0) tail.Append(',');
                    tail.Append("{\"pid\":").Append(anc[i].Pid.ToString(CultureInfo.InvariantCulture)).Append(",\"name\":");
                    Json.WriteString(tail, (anc[i].Name ?? "").ToLowerInvariant());
                    tail.Append('}');
                }
            }
            catch { }
            tail.Append("]}}\n");

            byte[] h = Utf8.GetBytes(head.ToString());
            byte[] t = Utf8.GetBytes(tail.ToString());
            long total = (long)h.Length + payloadLen + t.Length;
            if (total > MaxLineBytes) return null;
            var line = new byte[total];
            Buffer.BlockCopy(h, 0, line, 0, h.Length);
            Buffer.BlockCopy(payloadBytes, payloadStart, line, h.Length, payloadLen);
            Buffer.BlockCopy(t, 0, line, h.Length + payloadLen, t.Length);
            return line;
        }

        private static void AppendEnv(StringBuilder sb, string key, string env, ref bool first)
        {
            string v = Environment.GetEnvironmentVariable(env);
            if (string.IsNullOrEmpty(v)) return;
            if (!first) sb.Append(',');
            first = false;
            Json.WriteString(sb, key);
            sb.Append(':');
            Json.WriteString(sb, v);
        }

        /// <summary>Writes one line to the pipe; with wait &gt; 0 returns the reply line (or null).</summary>
        internal static unsafe string Send(string pipePath, byte[] line, int waitMs)
        {
            var sw = Stopwatch.StartNew();
            IntPtr h = INVALID_HANDLE_VALUE;
            while (true)
            {
                // The emitter may run elevated (child of an elevated agent) and the hub at medium integrity:
                // never let the pipe server impersonate the client beyond the anonymous level.
                h = CreateFileW(pipePath, GENERIC_READ | GENERIC_WRITE, 0, IntPtr.Zero, OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS, IntPtr.Zero);
                if (h != INVALID_HANDLE_VALUE) break;
                int err = Marshal.GetLastWin32Error();
                // No hub: the pipe does not exist. Leave at once.
                if (err != ERROR_PIPE_BUSY) return null;
                int left = ConnectTimeoutMs - (int)sw.ElapsedMilliseconds;
                if (left <= 0) return null;
                WaitNamedPipeW(pipePath, (uint)left);
                if (sw.ElapsedMilliseconds >= ConnectTimeoutMs) return null;
            }
            IntPtr ev = CreateEventW(IntPtr.Zero, true, false, IntPtr.Zero);
            try
            {
                var ov = new OVERLAPPED { hEvent = ev };
                int writeBudget = 1000 + line.Length / 4096; // generous for large payloads, still bounded
                fixed (byte* p = line)
                {
                    int written;
                    if (!WriteFile(h, p, line.Length, out written, &ov))
                    {
                        if (Marshal.GetLastWin32Error() != ERROR_IO_PENDING) return null;
                        if (WaitForSingleObject(ev, (uint)writeBudget) != WAIT_OBJECT_0) { CancelIoEx(h, &ov); GetOverlappedResult(h, &ov, out written, true); return null; }
                        if (!GetOverlappedResult(h, &ov, out written, false)) return null;
                    }
                }
                if (waitMs <= 0) return null;

                var reply = new MemoryStream();
                var buf = new byte[8192];
                var deadline = Stopwatch.StartNew();
                while (true)
                {
                    int left = waitMs - (int)deadline.ElapsedMilliseconds;
                    if (left <= 0) break;
                    ResetEvent(ev);
                    var rov = new OVERLAPPED { hEvent = ev };
                    int read;
                    fixed (byte* p = buf)
                    {
                        if (!ReadFile(h, p, buf.Length, out read, &rov))
                        {
                            int err = Marshal.GetLastWin32Error();
                            if (err != ERROR_IO_PENDING) break;
                            if (WaitForSingleObject(ev, (uint)left) != WAIT_OBJECT_0) { CancelIoEx(h, &rov); GetOverlappedResult(h, &rov, out read, true); break; }
                            if (!GetOverlappedResult(h, &rov, out read, false)) break;
                        }
                    }
                    if (read <= 0) break;
                    int nl = Array.IndexOf(buf, (byte)'\n', 0, read);
                    reply.Write(buf, 0, nl >= 0 ? nl : read);
                    if (nl >= 0 || reply.Length > MaxLineBytes) break;
                }
                return reply.Length == 0 ? null : Utf8.GetString(reply.ToArray());
            }
            finally
            {
                CloseHandle(ev);
                CloseHandle(h);
            }
        }

        private static void PrintReplyStdout(string reply)
        {
            var obj = Json.Parse(reply) as Dictionary<string, object>;
            string text = Json.Str(obj, "stdout");
            if (string.IsNullOrEmpty(text)) return;
            var bytes = Utf8.GetBytes(text);
            var stdout = Console.OpenStandardOutput();
            stdout.Write(bytes, 0, bytes.Length);
            stdout.Flush();
        }
    }
}
