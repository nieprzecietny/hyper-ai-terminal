using System;
using System.Collections.Generic;
using System.Globalization;

namespace HatBridge
{
    /// <summary>
    /// A parsed key chord, same grammar as parseKeyChord in packages/protocol/src/keys.ts:
    /// modifiers (ctrl, alt, shift, win) then one named key or one literal character, joined by "+".
    /// </summary>
    internal sealed class KeyChord
    {
        public bool Ctrl, Alt, Shift, Win;
        /// <summary>Named key (lower case) or null.</summary>
        public string Key;
        /// <summary>Literal character (one code point, may be a surrogate pair) or null.</summary>
        public string Char;

        /// <summary>A chord of modifiers only, such as "ctrl+win".</summary>
        public bool IsModifierOnly => Key == null && Char == null;

        public override string ToString()
        {
            var parts = new List<string>();
            if (Ctrl) parts.Add("ctrl");
            if (Alt) parts.Add("alt");
            if (Shift) parts.Add("shift");
            if (Win) parts.Add("win");
            if (!IsModifierOnly) parts.Add(Key ?? (Char == "+" ? "plus" : Char));
            return string.Join("+", parts);
        }

        private static readonly Dictionary<string, string> KeyAliases = new Dictionary<string, string>
        {
            { "escape", "esc" }, { "return", "enter" }, { "del", "delete" }, { "ins", "insert" },
            { "pgup", "pageup" }, { "pgdn", "pagedown" }, { "pgdown", "pagedown" }, { "spacebar", "space" },
        };

        private static readonly Dictionary<string, string> ModifierAliases = new Dictionary<string, string>
        {
            { "ctrl", "ctrl" }, { "alt", "alt" }, { "shift", "shift" }, { "win", "win" },
            { "control", "ctrl" }, { "option", "alt" }, { "meta", "alt" }, { "windows", "win" }, { "super", "win" },
        };

        /// <summary>Named key to (virtual key, character produced, extended).</summary>
        private static readonly Dictionary<string, Tuple<ushort, char, bool>> Named = BuildNamed();

        private static Dictionary<string, Tuple<ushort, char, bool>> BuildNamed()
        {
            var d = new Dictionary<string, Tuple<ushort, char, bool>>
            {
                { "enter", Tuple.Create((ushort)0x0D, '\r', false) },
                { "esc", Tuple.Create((ushort)0x1B, '\x1b', false) },
                { "tab", Tuple.Create((ushort)0x09, '\t', false) },
                { "space", Tuple.Create((ushort)0x20, ' ', false) },
                { "backspace", Tuple.Create((ushort)0x08, '\b', false) },
                { "delete", Tuple.Create((ushort)0x2E, '\0', true) },
                { "insert", Tuple.Create((ushort)0x2D, '\0', true) },
                { "up", Tuple.Create((ushort)0x26, '\0', true) },
                { "down", Tuple.Create((ushort)0x28, '\0', true) },
                { "left", Tuple.Create((ushort)0x25, '\0', true) },
                { "right", Tuple.Create((ushort)0x27, '\0', true) },
                { "home", Tuple.Create((ushort)0x24, '\0', true) },
                { "end", Tuple.Create((ushort)0x23, '\0', true) },
                { "pageup", Tuple.Create((ushort)0x21, '\0', true) },
                { "pagedown", Tuple.Create((ushort)0x22, '\0', true) },
            };
            for (int i = 1; i <= 24; i++) d["f" + i] = Tuple.Create((ushort)(0x70 + i - 1), '\0', false);
            return d;
        }

        public static bool IsNamed(string key) => key == "plus" || Named.ContainsKey(key);

        public static KeyChord Parse(string chord)
        {
            if (chord == null) throw new BridgeException(BridgeException.BadRequest, "Empty key chord");
            string raw = chord.Trim();
            if (raw.Length == 0) throw new BridgeException(BridgeException.BadRequest, "Empty key chord");
            if (CodePoints(raw) == 1) return new KeyChord { Char = raw };

            string[] parts = raw.Split('+');
            for (int i = 0; i < parts.Length; i++) parts[i] = parts[i].Trim();
            foreach (var p in parts)
                if (p.Length == 0) throw new BridgeException(BridgeException.BadRequest, "Invalid key chord \"" + chord + "\": use \"plus\" for the + key");

            var result = new KeyChord();
            for (int i = 0; i < parts.Length - 1; i++)
            {
                string m;
                if (!ModifierAliases.TryGetValue(parts[i].ToLowerInvariant(), out m))
                    throw new BridgeException(BridgeException.BadRequest, "Invalid key chord \"" + chord + "\": unknown modifier \"" + parts[i] + "\"");
                if (m == "ctrl") result.Ctrl = true;
                else if (m == "alt") result.Alt = true;
                else if (m == "shift") result.Shift = true;
                else result.Win = true;
            }
            string keyPart = parts[parts.Length - 1];
            string lower = keyPart.ToLowerInvariant();
            string lastModifier;
            if (ModifierAliases.TryGetValue(lower, out lastModifier))
            {
                // Modifiers only, e.g. "ctrl+win" (valid for global key input only).
                if (lastModifier == "ctrl") result.Ctrl = true;
                else if (lastModifier == "alt") result.Alt = true;
                else if (lastModifier == "shift") result.Shift = true;
                else result.Win = true;
                return result;
            }
            string alias;
            if (KeyAliases.TryGetValue(lower, out alias)) lower = alias;
            if (lower == "plus") { result.Char = "+"; return result; }
            if (Named.ContainsKey(lower)) { result.Key = lower; return result; }
            if (CodePoints(keyPart) == 1) { result.Char = keyPart; return result; }
            throw new BridgeException(BridgeException.BadRequest, "Invalid key chord \"" + chord + "\": unknown key \"" + keyPart + "\"");
        }

        private static int CodePoints(string s)
        {
            int n = 0;
            for (int i = 0; i < s.Length; i++)
            {
                n++;
                if (char.IsHighSurrogate(s[i]) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1])) i++;
            }
            return n;
        }

        /// <summary>Resolved key: virtual key, scan code, produced character, extended flag, extra modifiers from the layout.</summary>
        public struct Resolved
        {
            public ushort Vk;
            public ushort Scan;
            public char Ch;
            public bool Extended;
            public bool LayoutShift;
        }

        /// <summary>
        /// Virtual key, scan code and the character the key produces, the way a real key press arrives in a console.
        /// Characters that the keyboard layout cannot produce get VK 0 (like VK_PACKET input).
        /// </summary>
        public Resolved Resolve()
        {
            var r = new Resolved();
            if (Key != null)
            {
                var n = Named[Key];
                r.Vk = n.Item1;
                r.Ch = n.Item2;
                r.Extended = n.Item3;
                // What conhost reports for a real keyboard press.
                if (Ctrl && Key == "enter") r.Ch = '\n';
                else if (Ctrl && Key == "backspace") r.Ch = '\x7f';
                else if (Ctrl && Key == "space") r.Ch = ' ';
            }
            else
            {
                string s = Char;
                if (s.Length == 1)
                {
                    char c = s[0];
                    short scan = Native.VkKeyScanW(c);
                    int vk = scan & 0xFF;
                    int shiftState = (scan >> 8) & 0xFF;
                    if (scan != -1 && vk != 0xFF && (shiftState & ~1) == 0)
                    {
                        r.Vk = (ushort)vk;
                        r.LayoutShift = (shiftState & 1) != 0;
                    }
                    r.Ch = c;
                    if (Ctrl)
                    {
                        char lc = char.ToLowerInvariant(c);
                        if (lc >= 'a' && lc <= 'z') r.Ch = (char)(lc - 'a' + 1);
                        else if (c >= '@' && c <= '_') r.Ch = (char)(c & 0x1F);
                        else if (c == ' ') r.Ch = ' ';
                    }
                }
                else
                {
                    // Surrogate pair with modifiers: not representable as one key press. Caller types the pair.
                    r.Ch = '\0';
                }
            }
            if (r.Vk != 0) r.Scan = (ushort)Native.MapVirtualKeyW(r.Vk, Native.MAPVK_VK_TO_VSC);
            return r;
        }
    }
}
