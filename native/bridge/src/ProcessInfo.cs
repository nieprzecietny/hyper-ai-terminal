using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using static HatBridge.Native;

namespace HatBridge
{
    internal static class ProcessInfo
    {
        public static bool IsAlive(int pid)
        {
            if (pid <= 0) return false;
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero)
            {
                // Access denied means it exists (protected or another user's process).
                return Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;
            }
            try
            {
                uint code;
                if (!GetExitCodeProcess(h, out code)) return true;
                return code == STILL_ACTIVE;
            }
            finally { CloseHandle(h); }
        }

        /// <summary>True or false when known, null when the token cannot be read (which itself suggests elevation).</summary>
        public static bool? IsElevated(int pid)
        {
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                IntPtr token;
                if (!OpenProcessToken(h, TOKEN_QUERY, out token)) return null;
                try
                {
                    int elevated, len;
                    if (!GetTokenInformation(token, TokenElevation, out elevated, 4, out len)) return null;
                    return elevated != 0;
                }
                finally { CloseHandle(token); }
            }
            finally { CloseHandle(h); }
        }

        public static bool IsSelfElevated()
        {
            return IsElevated(System.Diagnostics.Process.GetCurrentProcess().Id) == true;
        }

        public static long CreationTime(int pid)
        {
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return 0;
            try
            {
                long c, e, k, u;
                return GetProcessTimes(h, out c, out e, out k, out u) ? c : 0;
            }
            finally { CloseHandle(h); }
        }

        public struct Entry
        {
            public int Pid;
            public int ParentPid;
            public string Name;
        }

        /// <summary>One snapshot of all processes: pid to (parent, exe name).</summary>
        public static Dictionary<int, Entry> Snapshot()
        {
            var map = new Dictionary<int, Entry>(512);
            IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snap == INVALID_HANDLE_VALUE || snap == IntPtr.Zero) return map;
            try
            {
                var e = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)) };
                if (!Process32FirstW(snap, ref e)) return map;
                do
                {
                    map[(int)e.th32ProcessID] = new Entry { Pid = (int)e.th32ProcessID, ParentPid = (int)e.th32ParentProcessID, Name = e.szExeFile ?? "" };
                } while (Process32NextW(snap, ref e));
            }
            finally { CloseHandle(snap); }
            return map;
        }

        /// <summary>
        /// Ancestors of <paramref name="pid"/>, nearest first, at most <paramref name="max"/>. Stops when a
        /// parent was created after its child (the parent pid was reused) or the chain loops.
        /// </summary>
        public static List<Entry> Ancestors(int pid, int max, Dictionary<int, Entry> snapshot = null)
        {
            var map = snapshot ?? Snapshot();
            var result = new List<Entry>();
            var seen = new HashSet<int> { pid };
            Entry cur;
            if (!map.TryGetValue(pid, out cur)) return result;
            long childCreated = CreationTime(pid);
            while (result.Count < max)
            {
                int ppid = cur.ParentPid;
                if (ppid <= 0 || seen.Contains(ppid)) break;
                Entry parent;
                if (!map.TryGetValue(ppid, out parent)) break;
                long parentCreated = CreationTime(ppid);
                if (childCreated != 0 && parentCreated != 0 && parentCreated > childCreated) break;
                result.Add(parent);
                seen.Add(ppid);
                cur = parent;
                if (parentCreated != 0) childCreated = parentCreated;
            }
            return result;
        }

        /// <summary>
        /// Liveness, lower-cased image file name and creation time (FILETIME, as a decimal string) of a pid,
        /// for detecting a reused pid. Uses only PROCESS_QUERY_LIMITED_INFORMATION, which a medium-integrity
        /// process is granted on the same user's elevated processes; when even that is denied (protected
        /// processes), the name comes from a Toolhelp snapshot and the creation time is null.
        /// </summary>
        public static Dictionary<string, object> Facts(int pid)
        {
            bool alive = false;
            string name = null;
            string started = null;
            if (pid > 0)
            {
                IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (h != IntPtr.Zero)
                {
                    try
                    {
                        uint code;
                        alive = !GetExitCodeProcess(h, out code) || code == STILL_ACTIVE;
                        var sb = new StringBuilder(1024);
                        int size = sb.Capacity;
                        if (QueryFullProcessImageNameW(h, 0, sb, ref size)) name = System.IO.Path.GetFileName(sb.ToString()).ToLowerInvariant();
                        long c, e, k, u;
                        if (GetProcessTimes(h, out c, out e, out k, out u) && c != 0) started = c.ToString(System.Globalization.CultureInfo.InvariantCulture);
                    }
                    finally { CloseHandle(h); }
                }
                else if (Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED)
                {
                    alive = true;
                }
                if (alive && name == null)
                {
                    Entry entry;
                    if (Snapshot().TryGetValue(pid, out entry)) name = entry.Name.ToLowerInvariant();
                }
            }
            return Json.Obj("alive", alive, "name", alive ? name : null, "startedAtFileTime", alive ? started : null);
        }

        /// <summary>
        /// Current directory, command line and "is attached to a console" of another process, read
        /// from its process parameters (PEB). All null when the process cannot be opened for reading
        /// (elevated, protected, gone) or is not a 64-bit process: callers must treat that as
        /// "unknown", never as a match.
        /// </summary>
        public static void Parameters(int pid, out string cwd, out string commandLine, out bool? hasConsole)
        {
            cwd = null;
            commandLine = null;
            hasConsole = null;
            if (pid <= 0 || IntPtr.Size != 8) return;
            IntPtr h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid);
            if (h == IntPtr.Zero) return;
            try
            {
                bool wow64;
                if (IsWow64Process(h, out wow64) && wow64) return;
                var pbi = new PROCESS_BASIC_INFORMATION();
                int returned;
                if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out returned) != 0) return;
                if (pbi.PebBaseAddress == IntPtr.Zero) return;
                // x64 layout: PEB.ProcessParameters at 0x20; RTL_USER_PROCESS_PARAMETERS.ConsoleHandle at
                // 0x10, CurrentDirectory.DosPath (UNICODE_STRING) at 0x38 and CommandLine at 0x70.
                IntPtr parameters = ReadPointer(h, IntPtr.Add(pbi.PebBaseAddress, 0x20));
                if (parameters == IntPtr.Zero) return;
                // The handle of the process's console connection. Zero for a process without a console
                // (a windowed program); -1, -2 and -3 are the creation-time requests "detached",
                // "new console" and "no window", which a started console program has replaced.
                long console;
                if (TryReadInt64(h, IntPtr.Add(parameters, 0x10), out console)) hasConsole = console != 0 && (console > 0 || console < -3);
                cwd = TrimDirectory(ReadUnicodeString(h, IntPtr.Add(parameters, 0x38)));
                commandLine = ReadUnicodeString(h, IntPtr.Add(parameters, 0x70));
            }
            catch (Exception) { /* a process that exits while it is read: unknown */ }
            finally { CloseHandle(h); }
        }

        private static bool TryReadInt64(IntPtr process, IntPtr address, out long value)
        {
            value = 0;
            var buf = new byte[8];
            IntPtr read;
            if (!ReadProcessMemory(process, address, buf, (IntPtr)buf.Length, out read) || read.ToInt64() != buf.Length) return false;
            value = BitConverter.ToInt64(buf, 0);
            return true;
        }

        private static IntPtr ReadPointer(IntPtr process, IntPtr address)
        {
            long value;
            return TryReadInt64(process, address, out value) ? (IntPtr)value : IntPtr.Zero;
        }

        /// <summary>UNICODE_STRING on x64: Length (bytes, 2), MaximumLength (2), padding (4), Buffer (8).</summary>
        private static string ReadUnicodeString(IntPtr process, IntPtr address)
        {
            var head = new byte[16];
            IntPtr read;
            if (!ReadProcessMemory(process, address, head, (IntPtr)head.Length, out read) || read.ToInt64() != head.Length) return null;
            int length = BitConverter.ToUInt16(head, 0);
            IntPtr buffer = (IntPtr)BitConverter.ToInt64(head, 8);
            if (length == 0) return "";
            if (buffer == IntPtr.Zero || length > 65534) return null;
            var data = new byte[length];
            if (!ReadProcessMemory(process, buffer, data, (IntPtr)data.Length, out read) || read.ToInt64() != data.Length) return null;
            return Encoding.Unicode.GetString(data);
        }

        /// <summary>The current directory is stored with a trailing backslash ("C:\work\"); a drive root keeps it.</summary>
        private static string TrimDirectory(string dir)
        {
            if (dir == null) return null;
            if (dir.Length > 3 && (dir.EndsWith("\\") || dir.EndsWith("/"))) return dir.Substring(0, dir.Length - 1);
            return dir;
        }

        /// <summary>
        /// Every process whose image file name is <paramref name="name"/> (case-insensitive), with what a
        /// caller needs to tell them apart: parent, creation time, current directory, command line and
        /// whether it is attached to a console (false for a windowed program of the same name).
        /// </summary>
        public static List<object> Find(string name)
        {
            var result = new List<object>();
            if (string.IsNullOrEmpty(name)) return result;
            foreach (var entry in Snapshot().Values)
            {
                if (!string.Equals(entry.Name, name, StringComparison.OrdinalIgnoreCase)) continue;
                string cwd, commandLine;
                bool? hasConsole;
                Parameters(entry.Pid, out cwd, out commandLine, out hasConsole);
                long created = CreationTime(entry.Pid);
                result.Add(Json.Obj(
                    "pid", entry.Pid,
                    "parentPid", entry.ParentPid,
                    "name", entry.Name.ToLowerInvariant(),
                    "startedAtFileTime", created != 0 ? created.ToString(System.Globalization.CultureInfo.InvariantCulture) : null,
                    "cwd", cwd,
                    "commandLine", commandLine,
                    "hasConsole", hasConsole.HasValue ? (object)hasConsole.Value : null));
            }
            return result;
        }

        public static string ImagePath(int pid)
        {
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                var sb = new StringBuilder(1024);
                int size = sb.Capacity;
                return QueryFullProcessImageNameW(h, 0, sb, ref size) ? sb.ToString() : null;
            }
            finally { CloseHandle(h); }
        }
    }
}
