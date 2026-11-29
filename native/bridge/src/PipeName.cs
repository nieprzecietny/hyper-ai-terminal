using System;
using System.Text;

namespace HatBridge
{
    /// <summary>Pipe naming rule of ARCHITECTURE.md 5.1; mirrors resolvePipePath / pipeNameFor in packages/protocol/src/ids.ts.</summary>
    internal static class PipeName
    {
        public const string Prefix = @"\\.\pipe\";
        public const string Basename = "hyper-ai-terminal.v1";

        /// <summary>Same result as JavaScript `username.toLowerCase().replace(/[^a-z0-9]/g, '_')`, evaluated per UTF-16 unit.</summary>
        public static string NameFor(string username)
        {
            var sb = new StringBuilder();
            foreach (char c in username ?? "")
            {
                if (c >= 'A' && c <= 'Z') sb.Append((char)(c + 32));
                else if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) sb.Append(c);
                else if (c == '\u0130') sb.Append("i_"); // JS lower-cases U+0130 to "i" + U+0307
                else if (c == '\u212A') sb.Append('k');  // KELVIN SIGN lower-cases to "k"
                else sb.Append('_');
            }
            string safe = sb.ToString();
            return Basename + "." + (safe.Length == 0 ? "user" : safe);
        }

        /// <summary>Full pipe path. <paramref name="explicitName"/> (from --pipe) wins, then HAT_PIPE, then USERNAME.</summary>
        public static string Resolve(string explicitName)
        {
            string name = explicitName != null && explicitName.Trim().Length > 0 ? explicitName.Trim() : null;
            if (name == null)
            {
                string env = Environment.GetEnvironmentVariable("HAT_PIPE");
                if (env != null && env.Trim().Length > 0) name = env.Trim();
            }
            if (name == null) name = NameFor(Environment.GetEnvironmentVariable("USERNAME") ?? "");
            return name.StartsWith(Prefix, StringComparison.Ordinal) ? name : Prefix + name;
        }
    }
}
