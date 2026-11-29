using System;
using System.Collections.Generic;
using System.Globalization;

namespace HatBridge
{
    /// <summary>"--name value" options, positionals, and everything after "--" kept verbatim.</summary>
    internal sealed class Args
    {
        public readonly string Command;
        public readonly Dictionary<string, string> Options = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        public readonly List<string> Positional = new List<string>();
        public readonly List<string> Rest = new List<string>();
        public bool HasRest;

        private static readonly HashSet<string> Flags = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "json", "no-restore", "help",
        };

        public Args(string[] argv)
        {
            int i = 0;
            if (argv.Length > 0 && !argv[0].StartsWith("--")) { Command = argv[0].ToLowerInvariant(); i = 1; }
            for (; i < argv.Length; i++)
            {
                string a = argv[i];
                if (a == "--")
                {
                    HasRest = true;
                    for (int j = i + 1; j < argv.Length; j++) Rest.Add(argv[j]);
                    break;
                }
                if (a.StartsWith("--") && a.Length > 2)
                {
                    string name = a.Substring(2);
                    int eq = name.IndexOf('=');
                    if (eq > 0) { Options[name.Substring(0, eq)] = name.Substring(eq + 1); continue; }
                    if (Flags.Contains(name) || i + 1 >= argv.Length) { Options[name] = "true"; continue; }
                    Options[name] = argv[++i];
                    continue;
                }
                Positional.Add(a);
            }
        }

        public string Get(string name, string def) => Options.TryGetValue(name, out var v) ? v : def;

        public int GetInt(string name, int def)
        {
            int v;
            return Options.TryGetValue(name, out var s) && int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out v) ? v : def;
        }

        public bool Has(string name) => Options.ContainsKey(name);
    }
}
