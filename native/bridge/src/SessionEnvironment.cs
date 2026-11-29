using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Linq;
using Microsoft.Win32;

namespace HatBridge
{
    /// <summary>
    /// Environment hygiene for `open`. Windows Terminal starts a tab opened through wt.exe with the caller's
    /// environment, so a hub that runs inside a Claude Code session (a tool process, a hook) would hand that
    /// session's markers to the new session, which then behaves as a child session (for example, transcript
    /// saving is off). The list was determined by comparing a process started by Claude Code 2.1.332 with one
    /// started by Explorer; see README.md.
    /// </summary>
    internal static class SessionEnvironment
    {
        /// <summary>Markers of a running Claude Code session: always removed.</summary>
        public static readonly string[] SessionMarkers =
        {
            "CLAUDECODE", "AI_AGENT", "CLAUDE_PID", "CLAUDE_CODE_ENTRYPOINT",
            // Set for hooks and plugins.
            "CLAUDE_PROJECT_DIR", "CLAUDE_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA", "CLAUDE_EFFORT", "CLAUDE_ENV_FILE",
        };

        /// <summary>Families of session markers (prefixes): always removed.</summary>
        public static readonly string[] SessionMarkerPrefixes =
        {
            "CLAUDE_CODE_CHILD_",      // CHILD_SESSION, CHILD_NOTES_DIR
            "CLAUDE_CODE_SESSION_",    // SESSION_ID, SESSION_ATTENDED
            "CLAUDE_CODE_MESSAGING_",  // MESSAGING_SOCKET, MESSAGING_TOKEN
        };

        /// <summary>
        /// Set by Claude Code for its tool shells. Removed only when a session marker was present (the caller
        /// really runs inside Claude Code) and the user has not set the variable in the persistent user or
        /// machine environment.
        /// </summary>
        public static readonly string[] ToolShellVariables =
        {
            "GIT_EDITOR", "GIT_TERMINAL_PROMPT", "GCM_INTERACTIVE", "GIT_ASKPASS", "NO_COLOR",
            "COREPACK_ENABLE_AUTO_PIN", "PYTHONIOENCODING", "NoDefaultCurrentDirectoryInExePath", "PSExecutionPolicyPreference",
        };

        /// <summary>The caller's pane identity; Windows Terminal assigns fresh values to every new pane.</summary>
        public static readonly string[] PaneIdentity = { "WT_SESSION", "WT_PROFILE_ID" };

        // Deliberately kept: HAT_PIPE, CLAUDE_CONFIG_DIR, every other CLAUDE_CODE_* setting (USE_BEDROCK,
        // DISABLE_TERMINAL_TITLE, ...), ANTHROPIC_*, proxies and certificates (NODE_EXTRA_CA_CERTS).

        public static bool IsSessionMarker(string name)
        {
            return SessionMarkers.Any(m => string.Equals(m, name, StringComparison.OrdinalIgnoreCase))
                || SessionMarkerPrefixes.Any(p => name.StartsWith(p, StringComparison.OrdinalIgnoreCase));
        }

        /// <summary>Removes the variables in place; returns the names removed.</summary>
        public static List<string> Clean(StringDictionary env)
        {
            var removed = new List<string>();
            var names = env.Keys.Cast<string>().ToList();
            bool insideSession = names.Any(IsSessionMarker);
            HashSet<string> persistent = insideSession ? PersistentNames() : null;
            foreach (var name in names)
            {
                bool drop = IsSessionMarker(name)
                    || PaneIdentity.Any(p => string.Equals(p, name, StringComparison.OrdinalIgnoreCase))
                    || (insideSession && ToolShellVariables.Any(t => string.Equals(t, name, StringComparison.OrdinalIgnoreCase)) && !persistent.Contains(name));
                if (!drop) continue;
                env.Remove(name);
                removed.Add(name);
            }
            removed.Sort(StringComparer.OrdinalIgnoreCase);
            return removed;
        }

        private static HashSet<string> PersistentNames()
        {
            var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey("Environment")) if (k != null) foreach (var n in k.GetValueNames()) set.Add(n);
                using (var k = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")) if (k != null) foreach (var n in k.GetValueNames()) set.Add(n);
            }
            catch { }
            return set;
        }
    }
}
