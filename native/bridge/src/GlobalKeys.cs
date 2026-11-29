using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using static HatBridge.Native;

namespace HatBridge
{
    /// <summary>
    /// System-wide key input (SendInput) for OS and third-party hotkeys such as Win+H.
    /// Every key pressed with phase "down" is remembered and released by "up", by <see cref="ReleaseAll"/>
    /// on exit, and automatically after maxHoldMs, so no key or modifier can stay stuck.
    /// </summary>
    internal static class GlobalKeys
    {
        public const int DefaultMaxHoldMs = 120000;
        private const ushort VK_SHIFT = 0x10, VK_CONTROL = 0x11, VK_MENU = 0x12, VK_LWIN = 0x5B, VK_MASK = 0xE8;
        private static readonly object Lock = new object();
        /// <summary>Held virtual keys (or unicode characters, as negative numbers) with their extended flag.</summary>
        private static readonly Dictionary<int, bool> Held = new Dictionary<int, bool>();
        private static Timer _holdTimer;

        private struct Stroke
        {
            public ushort Vk;
            public bool Extended;
            public char Unicode; // set when the layout cannot produce the character
        }

        public static void Send(List<string> chords, string phase, int maxHoldMs)
        {
            if (phase != "tap" && phase != "down" && phase != "up")
                throw new BridgeException(BridgeException.BadRequest, "phase must be tap, down or up");
            var parsed = new List<KeyChord>();
            foreach (var c in chords) parsed.Add(KeyChord.Parse(c));

            lock (Lock)
            {
                var inputs = new List<INPUT>();
                if (phase == "up")
                {
                    for (int i = parsed.Count - 1; i >= 0; i--)
                    {
                        var strokes = Strokes(parsed[i]);
                        // Releasing a held Win or Alt with nothing pressed in between opens the Start menu or a menu bar.
                        if (parsed[i].IsModifierOnly && (parsed[i].Win || parsed[i].Alt)) AddMask(inputs);
                        for (int j = strokes.Count - 1; j >= 0; j--) { Add(inputs, strokes[j], false); Held.Remove(KeyOf(strokes[j])); }
                    }
                }
                else
                {
                    foreach (var k in parsed)
                    {
                        var strokes = Strokes(k);
                        foreach (var s in strokes) Add(inputs, s, true);
                        if (phase == "tap")
                        {
                            for (int j = strokes.Count - 1; j >= 0; j--) Add(inputs, strokes[j], false);
                        }
                        else
                        {
                            foreach (var s in strokes) Held[KeyOf(s)] = s.Extended;
                        }
                    }
                }
                Submit(inputs);
                if (phase == "down")
                {
                    int hold = Math.Max(100, Math.Min(maxHoldMs <= 0 ? DefaultMaxHoldMs : maxHoldMs, 600000));
                    _holdTimer?.Dispose();
                    _holdTimer = new Timer(_ => ReleaseAll(), null, hold, Timeout.Infinite);
                }
                else if (Held.Count == 0)
                {
                    _holdTimer?.Dispose();
                    _holdTimer = null;
                }
            }
        }

        public static void ReleaseAll()
        {
            try
            {
                lock (Lock)
                {
                    if (Held.Count == 0) return;
                    var inputs = new List<INPUT>();
                    if (Held.ContainsKey(VK_LWIN) || Held.ContainsKey(VK_MENU)) AddMask(inputs);
                    // Non-modifiers first, then modifiers, so a release never produces a new chord.
                    foreach (var pass in new[] { false, true })
                    {
                        foreach (var kv in Held)
                        {
                            bool isMod = kv.Key == VK_SHIFT || kv.Key == VK_CONTROL || kv.Key == VK_MENU || kv.Key == VK_LWIN;
                            if (isMod != pass) continue;
                            if (kv.Key < 0) Add(inputs, new Stroke { Unicode = (char)(-kv.Key) }, false);
                            else Add(inputs, new Stroke { Vk = (ushort)kv.Key, Extended = kv.Value }, false);
                        }
                    }
                    Held.Clear();
                    _holdTimer?.Dispose();
                    _holdTimer = null;
                    Submit(inputs);
                }
            }
            catch { }
        }

        public static int HeldCount { get { lock (Lock) return Held.Count; } }

        private static int KeyOf(Stroke s) => s.Unicode != '\0' ? -(int)s.Unicode : s.Vk;

        private static List<Stroke> Strokes(KeyChord k)
        {
            var list = new List<Stroke>();
            if (k.Ctrl) list.Add(new Stroke { Vk = VK_CONTROL });
            if (k.Alt) list.Add(new Stroke { Vk = VK_MENU });
            if (k.Shift) list.Add(new Stroke { Vk = VK_SHIFT });
            if (k.Win) list.Add(new Stroke { Vk = VK_LWIN, Extended = true });
            if (k.IsModifierOnly)
            {
                // A hold-to-talk hotkey such as "ctrl+win": the modifiers are the whole chord.
            }
            else if (k.Key != null)
            {
                var r = k.Resolve();
                list.Add(new Stroke { Vk = r.Vk, Extended = r.Extended });
            }
            else if (k.Char.Length == 1)
            {
                char c = k.Char[0];
                short s = VkKeyScanW(c);
                int vk = s & 0xFF;
                int mods = (s >> 8) & 0xFF;
                if (s != -1 && vk != 0xFF && (mods & ~1) == 0)
                {
                    // For a hotkey the key matters, not the character: "win+h" means the H key.
                    if ((mods & 1) != 0 && !k.Shift && !(k.Ctrl || k.Alt || k.Win)) list.Insert(0, new Stroke { Vk = VK_SHIFT });
                    list.Add(new Stroke { Vk = (ushort)vk });
                }
                else
                {
                    if (k.Ctrl || k.Alt || k.Win) throw new BridgeException(BridgeException.NotSupported, "\"" + k + "\" cannot be pressed on the current keyboard layout");
                    list.Add(new Stroke { Unicode = c });
                }
            }
            else
            {
                throw new BridgeException(BridgeException.NotSupported, "\"" + k + "\" cannot be sent as a global key");
            }
            return list;
        }

        /// <summary>An unassigned key (VK 0xE8) pressed and released, so a following Win/Alt release is not a lone tap.</summary>
        private static void AddMask(List<INPUT> inputs)
        {
            Add(inputs, new Stroke { Vk = VK_MASK }, true);
            Add(inputs, new Stroke { Vk = VK_MASK }, false);
        }

        private static void Add(List<INPUT> inputs, Stroke s, bool down)
        {
            var i = new INPUT { type = INPUT_KEYBOARD };
            if (s.Unicode != '\0')
            {
                i.wVk = 0;
                i.wScan = s.Unicode;
                i.dwFlags = KEYEVENTF_UNICODE | (down ? 0 : KEYEVENTF_KEYUP);
            }
            else
            {
                i.wVk = s.Vk;
                i.wScan = (ushort)MapVirtualKeyW(s.Vk, MAPVK_VK_TO_VSC);
                i.dwFlags = (s.Extended ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP);
            }
            inputs.Add(i);
        }

        private static void Submit(List<INPUT> inputs)
        {
            if (inputs.Count == 0) return;
            uint n = SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
            if (n != inputs.Count)
                throw new BridgeException(BridgeException.Failed, "SendInput inserted " + n + " of " + inputs.Count + " events (error " + Marshal.GetLastWin32Error() + ")");
        }
    }
}
