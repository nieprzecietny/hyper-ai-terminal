using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using static HatBridge.Native;

namespace HatBridge
{
    /// <summary>The operations of `serve`, also used by the one-shot debug commands.</summary>
    internal static class Ops
    {
        public const int MaxDelayMs = 10000;

        // ------------------------------------------------------------------ sendInput
        /// <summary>
        /// items: [{kind:"keys", keys:[chord...]}, {kind:"text", text}, {kind:"paste", text}, {kind:"delay", ms}]
        /// Everything is validated and encoded before the first attach. Delays detach from the console.
        /// </summary>
        public static object SendInput(int pid, List<object> items)
        {
            if (items == null) throw new BridgeException(BridgeException.BadRequest, "input must be an array");
            var segments = new List<object>(); // List<INPUT_RECORD> or int (delay ms)
            var current = new List<INPUT_RECORD>();
            int records = 0;
            foreach (var o in items)
            {
                var item = o as Dictionary<string, object>;
                string kind = Json.Str(item, "kind");
                switch (kind)
                {
                    case "keys":
                        var keys = item.TryGetValue("keys", out var kv) ? kv as List<object> : null;
                        if (keys == null) throw new BridgeException(BridgeException.BadRequest, "keys must be an array");
                        foreach (var k in keys)
                        {
                            if (!(k is string chord)) throw new BridgeException(BridgeException.BadRequest, "key chords must be strings");
                            InputRecords.AddChord(current, KeyChord.Parse(chord));
                        }
                        break;
                    case "text":
                        string text = Json.Str(item, "text");
                        if (text == null) throw new BridgeException(BridgeException.BadRequest, "text must be a string");
                        if (text.IndexOf('\r') >= 0 || text.IndexOf('\n') >= 0)
                            throw new BridgeException(BridgeException.BadRequest, "text must not contain line breaks; use keys [\"enter\"] or paste");
                        InputRecords.AddText(current, text);
                        break;
                    case "paste":
                        string paste = Json.Str(item, "text");
                        if (paste == null) throw new BridgeException(BridgeException.BadRequest, "paste text must be a string");
                        InputRecords.AddPaste(current, paste);
                        break;
                    case "delay":
                        int ms = (int)Math.Max(0, Math.Min(MaxDelayMs, Json.Num(item, "ms", 0)));
                        if (current.Count > 0) { segments.Add(current); records += current.Count; current = new List<INPUT_RECORD>(); }
                        if (ms > 0) segments.Add(ms);
                        break;
                    default:
                        throw new BridgeException(BridgeException.BadRequest, "unknown input kind \"" + kind + "\"");
                }
            }
            if (current.Count > 0) { segments.Add(current); records += current.Count; }

            foreach (var seg in segments)
            {
                if (seg is int delay) { Thread.Sleep(delay); continue; }
                var recs = (List<INPUT_RECORD>)seg;
                ConsoleSession.With(pid, a => { a.Write(recs); return true; });
            }
            return Json.Obj("records", records);
        }

        // ------------------------------------------------------------------ consoleInfo
        public static object ConsoleInfo(int pid)
        {
            return ConsoleSession.With(pid, a =>
            {
                IntPtr cw = a.ConsoleWindow();
                IntPtr owner = cw == IntPtr.Zero ? IntPtr.Zero : GetAncestor(cw, GA_ROOTOWNER);
                uint inMode = 0;
                bool haveMode = GetConsoleMode(a.RequireInput(), out inMode);
                return Json.Obj(
                    "pid", pid,
                    "title", a.GetTitle(),
                    "consoleWindow", Windows.Id(cw),
                    "consoleWindowClass", Windows.ClassName(cw),
                    "ownerWindow", Windows.Id(owner),
                    "ownerWindowClass", Windows.ClassName(owner),
                    "inputMode", haveMode ? (object)(long)inMode : null,
                    "processes", a.ProcessList().Select(p => (object)p).ToList());
            });
        }

        // ------------------------------------------------------------------ isAlive
        /// <summary>{alive, name, startedAtFileTime}: name and creation time let callers detect a reused pid.</summary>
        public static object IsAlive(int pid) => ProcessInfo.Facts(pid);

        // ------------------------------------------------------------------ findProcesses
        /// <summary>
        /// [{pid, parentPid, name, startedAtFileTime, cwd, commandLine, hasConsole}] for an image file
        /// name such as "codex.exe". cwd, commandLine and hasConsole are null when the process cannot
        /// be read (elevated).
        /// </summary>
        public static object FindProcesses(string name)
        {
            if (string.IsNullOrEmpty(name) || name.Length > 260 || name.IndexOfAny(new[] { '\\', '/', ':' }) >= 0)
                throw new BridgeException(BridgeException.BadRequest, "\"name\" must be an image file name such as \"codex.exe\"");
            return ProcessInfo.Find(name);
        }

        public static int Pid(Dictionary<string, object> req, string key = "pid")
        {
            double d = Json.Num(req, key, -1);
            if (d <= 0 || d > int.MaxValue || Math.Floor(d) != d) throw new BridgeException(BridgeException.BadRequest, "\"" + key + "\" must be a positive integer");
            return (int)d;
        }
    }
}
