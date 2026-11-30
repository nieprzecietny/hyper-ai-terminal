using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using static HatBridge.Native;

namespace HatBridge
{
    /// <summary>
    /// `serve`: JSON lines on stdin (requests) and stdout (responses and events). Diagnostics on stderr.
    /// Exits when stdin closes. See README.md for the protocol.
    ///
    /// Requests run on lanes so that a slow UI Automation call never delays typing:
    ///   console: sendInput, consoleInfo        ui: focus, windows, tabs, open, scroll        keys: globalKeys
    /// Each request has a timeout. On timeout the request is answered with code "timeout"; a lane stuck
    /// while attached to a console makes the bridge exit (the controller restarts it), any other stuck
    /// lane is replaced by a fresh thread.
    /// </summary>
    internal static class Server
    {
        public const string Version = "0.1.0";
        public const int ProtocolVersion = 1;

        private static Stream _out;
        private static Stream _err;
        private static readonly object OutLock = new object();
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, false);
        private static readonly Dictionary<string, Lane> Lanes = new Dictionary<string, Lane>();
        private static volatile bool _exiting;

        private static readonly Dictionary<string, int> DefaultTimeouts = new Dictionary<string, int>
        {
            { "sendInput", 4000 }, { "consoleInfo", 2000 }, { "readScreen", 2000 }, { "focus", 6000 }, { "listWindows", 6000 },
            { "cycleTab", 5000 }, { "cycleWindow", 4000 }, { "selectTab", 4000 }, { "focusWindow", 3000 },
            { "open", 6000 }, { "scroll", 4000 }, { "globalKeys", 2000 }, { "releaseKeys", 2000 },
        };

        private static readonly Dictionary<string, string> LaneOf = new Dictionary<string, string>
        {
            { "sendInput", "console" }, { "consoleInfo", "console" }, { "readScreen", "console" },
            { "focus", "ui" }, { "listWindows", "ui" }, { "cycleTab", "ui" }, { "cycleWindow", "ui" },
            { "selectTab", "ui" }, { "focusWindow", "ui" }, { "open", "ui" }, { "scroll", "ui" },
            { "globalKeys", "keys" }, { "releaseKeys", "keys" },
        };

        public static int Run()
        {
            // Keep our own pipes before leaving whatever console we were started with.
            _out = Console.OpenStandardOutput();
            _err = Console.OpenStandardError();
            var input = Console.OpenStandardInput();
            FreeConsole();
            ConsoleSession.InstallCtrlHandler();
            AppDomain.CurrentDomain.UnhandledException += (s, e) =>
            {
                Log("fatal: " + e.ExceptionObject);
                GlobalKeys.ReleaseAll();
                TerminateProcess(GetCurrentProcess(), 70);
            };
            AppDomain.CurrentDomain.ProcessExit += (s, e) => GlobalKeys.ReleaseAll();

            foreach (var name in new[] { "console", "ui", "keys" }) Lanes[name] = new Lane(name);
            var monitor = new Thread(Monitor) { IsBackground = true, Name = "watchdog" };
            monitor.Start();

            Emit(Json.Obj("event", "ready", "version", Version, "protocol", ProtocolVersion, "pid", Process.GetCurrentProcess().Id));

            var reader = new StreamReader(input, Utf8, false, 65536);
            try
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.Length == 0) continue;
                    if (!Dispatch(line)) break;
                }
            }
            catch (Exception e)
            {
                Log("stdin: " + e.Message);
            }
            Shutdown(0);
            return 0;
        }

        private static void Shutdown(int code)
        {
            if (_exiting) return;
            _exiting = true;
            GlobalKeys.ReleaseAll();
            try { lock (OutLock) _out.Flush(); } catch { }
            TerminateProcess(GetCurrentProcess(), (uint)code);
        }

        /// <summary>Returns false when the server should stop.</summary>
        private static bool Dispatch(string line)
        {
            Dictionary<string, object> req;
            try { req = Json.Parse(line) as Dictionary<string, object>; }
            catch (Exception e) { Emit(Json.Obj("event", "error", "message", "unparseable request: " + e.Message)); return true; }
            if (req == null) { Emit(Json.Obj("event", "error", "message", "request must be an object")); return true; }
            object id = req.TryGetValue("id", out var idv) ? idv : null;
            string op = Json.Str(req, "op");
            if (op == null) { Reply(id, null, new BridgeException(BridgeException.BadRequest, "missing op")); return true; }

            switch (op)
            {
                case "ping":
                    Reply(id, Json.Obj("version", Version, "protocol", ProtocolVersion, "pid", Process.GetCurrentProcess().Id), null);
                    return true;
                case "isAlive":
                    try { Reply(id, Ops.IsAlive(Ops.Pid(req)), null); }
                    catch (BridgeException e) { Reply(id, null, e); }
                    return true;
                case "findProcesses":
                    try { Reply(id, Ops.FindProcesses(Json.Str(req, "name")), null); }
                    catch (BridgeException e) { Reply(id, null, e); }
                    return true;
                case "shutdown":
                    Reply(id, true, null);
                    return false;
            }

            if (!LaneOf.TryGetValue(op, out var laneName))
            {
                Reply(id, null, new BridgeException(BridgeException.BadRequest, "unknown op \"" + op + "\""));
                return true;
            }
            int timeout = DefaultTimeouts[op];
            double t = Json.Num(req, "timeoutMs", -1);
            if (t > 0) timeout = (int)Math.Max(100, Math.Min(60000, t));
            Lanes[laneName].Enqueue(new Job { Id = id, Op = op, Request = req, TimeoutMs = timeout });
            return true;
        }

        private static object Execute(string op, Dictionary<string, object> req)
        {
            switch (op)
            {
                case "sendInput":
                    return Ops.SendInput(Ops.Pid(req), req.TryGetValue("input", out var inp) ? inp as List<object> : null);
                case "consoleInfo":
                    return Ops.ConsoleInfo(Ops.Pid(req));
                case "readScreen":
                    {
                        int pid = Ops.Pid(req);
                        return ConsoleSession.With(pid, a => a.ReadScreen());
                    }
                case "focus":
                    return Terminal.Focus(Ops.Pid(req));
                case "listWindows":
                    return Terminal.ListWindows();
                case "cycleTab":
                    return Terminal.CycleTab((int)Json.Num(req, "delta", 1));
                case "cycleWindow":
                    return Terminal.CycleWindow((int)Json.Num(req, "delta", 1));
                case "selectTab":
                    Terminal.SelectTab(Json.Str(req, "windowId"), (int)Json.Num(req, "tabIndex", -1));
                    return true;
                case "focusWindow":
                    Terminal.FocusWindow(Json.Str(req, "windowId"));
                    return true;
                case "open":
                    return Terminal.Open(Json.Str(req, "command") ?? "", Json.Str(req, "cwd"), Json.Str(req, "placement") ?? "tab",
                        Json.Str(req, "profile"), Json.Str(req, "title"));
                case "scroll":
                    return Terminal.Scroll(Json.Has(req, "pid") ? Ops.Pid(req) : 0, Json.Str(req, "direction") ?? "up", Json.Str(req, "amount") ?? "line");
                case "globalKeys":
                    {
                        var keys = req.TryGetValue("keys", out var kv) ? kv as List<object> : null;
                        if (keys == null) throw new BridgeException(BridgeException.BadRequest, "keys must be an array");
                        var chords = new List<string>();
                        foreach (var k in keys) chords.Add(k as string ?? throw new BridgeException(BridgeException.BadRequest, "key chords must be strings"));
                        GlobalKeys.Send(chords, Json.Str(req, "phase") ?? "tap", (int)Json.Num(req, "maxHoldMs", GlobalKeys.DefaultMaxHoldMs));
                        return true;
                    }
                case "releaseKeys":
                    GlobalKeys.ReleaseAll();
                    return true;
            }
            throw new BridgeException(BridgeException.BadRequest, "unknown op \"" + op + "\"");
        }

        // ------------------------------------------------------------------ output
        private static void Reply(object id, object result, Exception error)
        {
            Dictionary<string, object> msg;
            if (error == null) msg = Json.Obj("id", id, "ok", true, "result", result);
            else
            {
                string code = error is BridgeException be ? be.Code : BridgeException.Failed;
                if (code == BridgeException.BadRequest) code = BridgeException.Failed;
                msg = Json.Obj("id", id, "ok", false, "error", Json.Obj("code", code, "message", error.Message,
                    "detail", error is BridgeException ? null : error.GetType().Name));
            }
            Emit(msg);
        }

        public static void Emit(Dictionary<string, object> msg)
        {
            var bytes = Utf8.GetBytes(Json.Serialize(msg) + "\n");
            lock (OutLock)
            {
                try { _out.Write(bytes, 0, bytes.Length); _out.Flush(); }
                catch { Shutdown(0); }
            }
        }

        public static void Log(string message)
        {
            try
            {
                var bytes = Utf8.GetBytes("[hat-bridge] " + message.Replace('\n', ' ').Replace('\r', ' ') + "\n");
                lock (OutLock) { _err?.Write(bytes, 0, bytes.Length); _err?.Flush(); }
            }
            catch { }
        }

        // ------------------------------------------------------------------ lanes
        private sealed class Job
        {
            public object Id;
            public string Op;
            public Dictionary<string, object> Request;
            public int TimeoutMs;
            public long StartedAt; // Stopwatch ticks, 0 while queued
            public int Done;       // 0 running, 1 answered
        }

        private sealed class Lane
        {
            public readonly string Name;
            private readonly BlockingCollection<Job> _queue = new BlockingCollection<Job>();
            private Thread _thread;
            public volatile Job Current;
            public volatile uint ThreadId;

            public Lane(string name)
            {
                Name = name;
                StartThread();
            }

            public void Enqueue(Job job) => _queue.Add(job);

            public void StartThread()
            {
                var t = new Thread(Loop) { IsBackground = true, Name = "lane-" + Name };
                t.SetApartmentState(ApartmentState.MTA);
                _thread = t;
                t.Start(t);
            }

            private void Loop(object self)
            {
                ThreadId = GetCurrentThreadId();
                foreach (var job in _queue.GetConsumingEnumerable())
                {
                    if (_thread != self) { _queue.Add(job); return; } // replaced: hand the job back
                    job.StartedAt = Stopwatch.GetTimestamp();
                    Current = job;
                    object result = null;
                    Exception error = null;
                    try { result = Execute(job.Op, job.Request); }
                    catch (Exception e) { error = e; }
                    Current = null;
                    if (Interlocked.Exchange(ref job.Done, 1) == 0) Reply(job.Id, result, error);
                    if (_thread != self) return; // the watchdog replaced this thread while it was stuck
                }
            }

            /// <summary>Called by the watchdog for a job past its deadline.</summary>
            public void Abandon(Job job)
            {
                if (Interlocked.Exchange(ref job.Done, 1) != 0) return;
                Reply(job.Id, null, new BridgeException(BridgeException.Timeout, job.Op + " did not finish within " + job.TimeoutMs + " ms"));
                Log("lane " + Name + ": " + job.Op + " timed out");
                if (ConsoleSession.AttachedPid != 0 && ConsoleSession.OwnerThreadId == ThreadId)
                {
                    // Stuck while attached to someone's console: only a fresh process is clean.
                    Log("stuck while attached to a console; exiting");
                    Shutdown(3);
                }
                Current = null;
                StartThread();
            }
        }

        private static void Monitor()
        {
            while (true)
            {
                Thread.Sleep(25);
                long now = Stopwatch.GetTimestamp();
                foreach (var lane in Lanes.Values)
                {
                    var job = lane.Current;
                    if (job == null || job.StartedAt == 0 || job.Done != 0) continue;
                    double elapsedMs = (now - job.StartedAt) * 1000.0 / Stopwatch.Frequency;
                    if (elapsedMs > job.TimeoutMs) lane.Abandon(job);
                }
            }
        }
    }
}
