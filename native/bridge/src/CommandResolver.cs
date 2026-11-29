using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;

namespace HatBridge
{
    internal static class CommandLine
    {
        /// <summary>Quotes one argument for CommandLineToArgvW / the MSVC runtime.</summary>
        public static string Quote(string arg)
        {
            if (arg == null) arg = "";
            if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
            var sb = new StringBuilder("\"");
            for (int i = 0; i < arg.Length; i++)
            {
                int backslashes = 0;
                while (i < arg.Length && arg[i] == '\\') { backslashes++; i++; }
                if (i == arg.Length) { sb.Append('\\', backslashes * 2); break; }
                if (arg[i] == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); }
                else { sb.Append('\\', backslashes); sb.Append(arg[i]); }
            }
            sb.Append('"');
            return sb.ToString();
        }

        public static string Join(IEnumerable<string> args) => string.Join(" ", args.Select(Quote));

        /// <summary>Finds an executable on PATH with PATHEXT, like the shell does. Null when not found.</summary>
        public static string FindOnPath(string name)
        {
            if (string.IsNullOrEmpty(name)) return null;
            var exts = (Environment.GetEnvironmentVariable("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
                .Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            bool hasExt = Path.HasExtension(name);
            IEnumerable<string> candidates(string basePath)
            {
                if (hasExt) yield return basePath;
                foreach (var e in exts) yield return basePath + e;
            }
            if (name.IndexOfAny(new[] { '\\', '/', ':' }) >= 0)
            {
                foreach (var c in candidates(name)) if (File.Exists(c)) return Path.GetFullPath(c);
                return null;
            }
            var dirs = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (var dir in dirs)
            {
                string d = dir.Trim().Trim('"');
                if (d.Length == 0) continue;
                foreach (var c in candidates(Path.Combine(d, name)))
                {
                    try { if (File.Exists(c)) return c; } catch { }
                }
            }
            return null;
        }
    }

    /// <summary>
    /// How `statusline` runs the original status line command given after "--".
    /// - One argument: a shell command line, run by the same kind of shell that started the bridge
    ///   (Git Bash or sh: -c; PowerShell: -Command; otherwise cmd.exe /d /s /c).
    /// - Several arguments: an argv. The first is resolved on PATH with PATHEXT; .cmd/.bat run through
    ///   cmd.exe, .ps1 through PowerShell, anything else directly.
    /// </summary>
    internal static class CommandResolver
    {
        public static ProcessStartInfo Build(List<string> rest)
        {
            if (rest.Count == 0) return null;
            if (rest.Count == 1) return ShellCommand(rest[0]);

            string exe = CommandLine.FindOnPath(rest[0]);
            var tail = rest.Skip(1).ToList();
            if (exe == null)
            {
                // Unknown to Windows (a bash function or alias, say): let the parent shell interpret it.
                return ShellCommand(CommandLine.Join(rest));
            }
            string ext = Path.GetExtension(exe).ToLowerInvariant();
            if (ext == ".cmd" || ext == ".bat")
                return new ProcessStartInfo(ComSpec(), "/d /s /c \"" + CommandLine.Quote(exe) + " " + CommandLine.Join(tail) + "\"");
            if (ext == ".ps1")
                return new ProcessStartInfo("powershell.exe", "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File " + CommandLine.Quote(exe) + " " + CommandLine.Join(tail));
            return new ProcessStartInfo(exe, CommandLine.Join(tail));
        }

        private static string ComSpec() => Environment.GetEnvironmentVariable("ComSpec") ?? "cmd.exe";

        private static ProcessStartInfo ShellCommand(string command)
        {
            string shell = ParentShell();
            string name = shell == null ? "" : Path.GetFileName(shell).ToLowerInvariant();
            if (name == "bash.exe" || name == "sh.exe" || name == "zsh.exe")
                return new ProcessStartInfo(shell, "-c " + CommandLine.Quote(command));
            if (name == "powershell.exe" || name == "pwsh.exe")
                return new ProcessStartInfo(shell, "-NoProfile -NonInteractive -Command " + CommandLine.Quote(command));
            return new ProcessStartInfo(ComSpec(), "/d /s /c \"" + command + "\"");
        }

        private static string ParentShell()
        {
            try
            {
                int self = Process.GetCurrentProcess().Id;
                var anc = ProcessInfo.Ancestors(self, 1);
                if (anc.Count == 0) return null;
                string n = anc[0].Name.ToLowerInvariant();
                if (n == "bash.exe" || n == "sh.exe" || n == "zsh.exe" || n == "powershell.exe" || n == "pwsh.exe")
                    return ProcessInfo.ImagePath(anc[0].Pid) ?? n;
            }
            catch { }
            return null;
        }
    }
}
