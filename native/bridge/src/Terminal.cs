using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using static HatBridge.Native;

namespace HatBridge
{
    /// <summary>Windows Terminal windows, tabs (through UI Automation), focus, open and scroll.</summary>
    internal static class Terminal
    {
        public sealed class Tab
        {
            public int Index;
            public string Title;
            public bool IsSelected;
            public AutomationElement Element;
        }

        // ------------------------------------------------------------------ tabs
        private static readonly PropertyCondition TabControlCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Tab);
        private static readonly PropertyCondition TabItemCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem);

        /// <summary>Tabs of a terminal window in visual order. Empty when UI Automation cannot read the window (elevated).</summary>
        public static List<Tab> Tabs(IntPtr hwnd)
        {
            var result = new List<Tab>();
            AutomationElement root;
            try { root = AutomationElement.FromHandle(hwnd); }
            catch (Exception e) { Server.Log("uia: window " + Windows.Id(hwnd) + ": " + e.Message); return result; }

            var cr = new CacheRequest();
            cr.Add(AutomationElement.NameProperty);
            cr.Add(SelectionItemPattern.IsSelectedProperty);
            cr.Add(SelectionItemPattern.Pattern);
            AutomationElementCollection items;
            try
            {
                AutomationElement strip = root.FindFirst(TreeScope.Descendants, TabControlCond);
                if (strip == null) return result;
                using (cr.Activate()) items = strip.FindAll(TreeScope.Descendants, TabItemCond);
            }
            catch (Exception e) { Server.Log("uia: tabs of " + Windows.Id(hwnd) + ": " + e.Message); return result; }

            int i = 0;
            foreach (AutomationElement item in items)
            {
                bool selected = false;
                try { selected = (bool)item.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty); } catch { }
                string name = "";
                try { name = item.Cached.Name ?? ""; } catch { }
                result.Add(new Tab { Index = i++, Title = name, IsSelected = selected, Element = item });
            }
            return result;
        }

        private static void Select(Tab tab)
        {
            object p;
            if (tab.Element.TryGetCachedPattern(SelectionItemPattern.Pattern, out p) || tab.Element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p))
            {
                ((SelectionItemPattern)p).Select();
                return;
            }
            throw new BridgeException(BridgeException.NotSupported, "The tab cannot be selected through UI Automation");
        }

        public static Dictionary<string, object> WindowInfo(IntPtr hwnd, IntPtr foreground, int zOrder, List<Tab> tabs = null)
        {
            bool elevated = Windows.IsElevatedWindow(hwnd);
            if (tabs == null) tabs = elevated ? new List<Tab>() : Tabs(hwnd);
            return Json.Obj(
                "id", Windows.Id(hwnd),
                "title", Windows.Title(hwnd),
                "isForeground", hwnd == foreground,
                "tabs", tabs.Select(t => (object)Json.Obj("index", t.Index, "title", t.Title, "isSelected", t.IsSelected)).ToList(),
                "zOrder", zOrder,
                "minimized", IsIconic(hwnd),
                "elevated", elevated);
        }

        public static object ListWindows()
        {
            IntPtr fg = GetForegroundWindow();
            var z = Windows.TerminalWindowsByZOrder();
            return Windows.TerminalWindowsStable().Select(h => (object)WindowInfo(h, fg, z.IndexOf(h))).ToList();
        }

        private static IntPtr RequireWindow(string windowId)
        {
            IntPtr h = Windows.ParseId(windowId);
            if (!Windows.IsTerminalWindow(h)) throw new BridgeException(BridgeException.TargetNotFound, "No terminal window " + windowId);
            return h;
        }

        public static void SelectTab(string windowId, int tabIndex)
        {
            IntPtr h = RequireWindow(windowId);
            var tabs = Tabs(h);
            if (tabs.Count == 0) throw Unreadable(h);
            if (tabIndex < 0 || tabIndex >= tabs.Count) throw new BridgeException(BridgeException.TargetNotFound, "Tab " + tabIndex + " does not exist (the window has " + tabs.Count + ")");
            Select(tabs[tabIndex]);
        }

        private static BridgeException Unreadable(IntPtr h)
        {
            return Windows.IsElevatedWindow(h)
                ? new BridgeException(BridgeException.AccessDenied, "The terminal window runs elevated; its tabs are not accessible")
                : new BridgeException(BridgeException.Failed, "The tabs of the terminal window could not be read");
        }

        public static void FocusWindow(string windowId)
        {
            IntPtr h = RequireWindow(windowId);
            if (!Windows.ForceForeground(h)) throw new BridgeException(BridgeException.Failed, "Windows refused to bring the terminal window to the foreground");
        }

        public static object CycleTab(int delta)
        {
            IntPtr h = Windows.CurrentTerminalWindow();
            if (h == IntPtr.Zero) return null;
            var tabs = Tabs(h);
            if (tabs.Count == 0) throw Unreadable(h);
            int cur = tabs.FindIndex(t => t.IsSelected);
            if (cur < 0) cur = 0;
            int next = Mod(cur + delta, tabs.Count);
            if (next != cur) Select(tabs[next]);
            Windows.ForceForeground(h);
            var after = WaitTabs(h, next);
            return WindowInfo(h, GetForegroundWindow(), Windows.TerminalWindowsByZOrder().IndexOf(h), after);
        }

        private static List<Tab> WaitTabs(IntPtr h, int selected)
        {
            var sw = Stopwatch.StartNew();
            while (true)
            {
                var tabs = Tabs(h);
                if (sw.ElapsedMilliseconds > 300 || (selected < tabs.Count && tabs[selected].IsSelected)) return tabs;
                Thread.Sleep(20);
            }
        }

        public static object CycleWindow(int delta)
        {
            var windows = Windows.TerminalWindowsStable();
            if (windows.Count == 0) return null;
            IntPtr cur = Windows.CurrentTerminalWindow();
            int idx = windows.IndexOf(cur);
            int next = idx < 0 ? 0 : Mod(idx + delta, windows.Count);
            IntPtr target = windows[next];
            Windows.ForceForeground(target);
            return WindowInfo(target, GetForegroundWindow(), Windows.TerminalWindowsByZOrder().IndexOf(target));
        }

        private static int Mod(int a, int n) => ((a % n) + n) % n;

        // ------------------------------------------------------------------ focus by pid
        private sealed class ConsoleFacts
        {
            public string Title;
            public IntPtr ConsoleWindow;
            public IntPtr Owner;
        }

        private static ConsoleFacts ReadConsole(int pid)
        {
            return ConsoleSession.With(pid, a =>
            {
                IntPtr cw = a.ConsoleWindow();
                return new ConsoleFacts
                {
                    Title = a.GetTitle(),
                    ConsoleWindow = cw,
                    Owner = cw == IntPtr.Zero ? IntPtr.Zero : GetAncestor(cw, GA_ROOTOWNER),
                };
            });
        }

        private static readonly PropertyCondition PaneCond = new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl");

        /// <summary>Visible panes (TermControl elements) of a window: only the selected tab's panes are in the tree.</summary>
        private static List<AutomationElement> Panes(IntPtr hwnd)
        {
            var list = new List<AutomationElement>();
            try
            {
                var root = AutomationElement.FromHandle(hwnd);
                var cr = new CacheRequest();
                cr.Add(AutomationElement.NameProperty);
                cr.Add(AutomationElement.HasKeyboardFocusProperty);
                AutomationElementCollection found;
                using (cr.Activate()) found = root.FindAll(TreeScope.Descendants, PaneCond);
                foreach (AutomationElement e in found) list.Add(e);
            }
            catch (Exception e) { Server.Log("uia: panes of " + Windows.Id(hwnd) + ": " + e.Message); }
            return list;
        }

        private static string CachedName(AutomationElement e)
        {
            try { return e.Cached.Name ?? ""; } catch { return ""; }
        }

        /// <summary>Where the console of a pid is shown.</summary>
        private sealed class Location
        {
            public IntPtr Window;
            public int? TabIndex;
            public string Method;
            public bool Conhost;
            public bool WindowFocused;
        }

        /// <summary>
        /// Finds the window and tab hosting the console of <paramref name="pid"/> and selects the tab.
        /// Window: the pseudo console window of a Windows Terminal pane is owned by the terminal window
        /// (GetConsoleWindow + GA_ROOTOWNER), which is exact. Tab: a unique marker is appended to the console
        /// title; the tab whose header shows it hosts the target as its active pane; the title is then
        /// restored. A window with one tab and one pane needs no marker.
        /// With <paramref name="paneSearch"/> (focus only), a target in an inactive split pane is found by
        /// bringing the window forward and moving the focus through the panes of each tab until the header
        /// shows the marker; if nothing matches, the original tab and pane are restored.
        /// </summary>
        private static Location Locate(int pid, bool paneSearch)
        {
            var facts = ReadConsole(pid);
            string ownerClass = Windows.ClassName(facts.Owner);

            // Classic console window (conhost, no terminal): the window is the session.
            if (ownerClass == Windows.ConhostClass && IsWindowVisible(facts.Owner))
                return new Location { Window = facts.Owner, TabIndex = 0, Method = "conhost", Conhost = true };

            var candidates = new List<IntPtr>();
            if (ownerClass == Windows.TerminalClass)
            {
                if (Windows.IsElevatedWindow(facts.Owner))
                    return new Location { Window = facts.Owner, Method = "elevated-window" };
                candidates.Add(facts.Owner);
            }
            else candidates.AddRange(Windows.TerminalWindowsByZOrder().Where(h => !Windows.IsElevatedWindow(h)));
            if (candidates.Count == 0)
            {
                if (facts.ConsoleWindow == IntPtr.Zero || ownerClass == null)
                    throw new BridgeException(BridgeException.NotSupported, "The console of process " + pid + " has no window (not hosted by Windows Terminal or a console window)");
                throw new BridgeException(BridgeException.NotSupported, "The console of process " + pid + " is hosted by an unknown window (" + ownerClass + ")");
            }

            if (candidates.Count == 1)
            {
                var tabs = Tabs(candidates[0]);
                if (tabs.Count == 1 && Panes(candidates[0]).Count <= 1)
                    return new Location { Window = candidates[0], TabIndex = 0, Method = "single-tab" };
            }

            string marker = "[hat:" + Guid.NewGuid().ToString("N").Substring(0, 8) + "]";
            string original = facts.Title;
            string marked = null;
            Action mark = () =>
            {
                // Re-reads the title first: a program that updated its title meanwhile keeps the update.
                ConsoleSession.With(pid, a =>
                {
                    string now = a.GetTitle();
                    if (marked != null && now == marked) return false;
                    original = now;
                    marked = (now.Length > 200 ? now.Substring(0, 200) : now) + " " + marker;
                    a.SetTitle(marked);
                    return true;
                });
            };
            Func<IntPtr, int, bool> headerShows = (w, index) =>
            {
                var tabs = Tabs(w);
                return index < tabs.Count && tabs[index].Title.IndexOf(marker, StringComparison.Ordinal) >= 0;
            };
            mark();
            Location result = null;
            try
            {
                var poll = Stopwatch.StartNew();
                long lastMark = 0;
                while (result == null && poll.ElapsedMilliseconds < 500)
                {
                    foreach (var w in candidates)
                    {
                        var hit = Tabs(w).FirstOrDefault(t => t.Title.IndexOf(marker, StringComparison.Ordinal) >= 0);
                        if (hit == null) continue;
                        if (!hit.IsSelected) Select(hit);
                        result = new Location { Window = w, TabIndex = hit.Index, Method = "marker" };
                        break;
                    }
                    if (result != null) break;
                    Thread.Sleep(25);
                    if (poll.ElapsedMilliseconds - lastMark > 250) { lastMark = poll.ElapsedMilliseconds; mark(); }
                }

                if (result == null && paneSearch && candidates.Count == 1)
                    result = SearchPanes(candidates[0], headerShows, mark);
            }
            finally
            {
                try
                {
                    ConsoleSession.With(pid, a =>
                    {
                        // Restore unless the program has set a new title meanwhile.
                        if (a.GetTitle() == marked) a.SetTitle(original);
                        return true;
                    });
                }
                catch (Exception e) { Server.Log("focus: could not restore the title of " + pid + ": " + e.Message); }
            }
            if (result != null) return result;

            // Nothing shows the marker: a renamed tab, or a profile that suppresses application titles.
            if (ownerClass == Windows.TerminalClass) return new Location { Window = facts.Owner, Method = "window-only" };
            throw new BridgeException(BridgeException.TargetNotFound, "No terminal tab shows the console of process " + pid);
        }

        /// <summary>Moves the focus through the split panes of each tab until the header shows the marker.</summary>
        private static Location SearchPanes(IntPtr w, Func<IntPtr, int, bool> headerShows, Action mark)
        {
            var tabs = Tabs(w);
            if (tabs.Count == 0) return null;
            bool focused = Windows.ForceForeground(w);
            var origTab = tabs.FirstOrDefault(t => t.IsSelected);
            AutomationElement origPane = null;
            var order = new List<int>();
            if (origTab != null) order.Add(origTab.Index);
            order.AddRange(tabs.Where(t => !t.IsSelected).Select(t => t.Index).Take(30));
            var sw = Stopwatch.StartNew();
            foreach (int index in order)
            {
                if (sw.ElapsedMilliseconds > 3500) break;
                if (origTab == null || index != origTab.Index)
                {
                    var fresh = Tabs(w);
                    if (index >= fresh.Count) continue;
                    Select(fresh[index]);
                    WaitTabs(w, index);
                }
                var panes = Panes(w);
                if (panes.Count < 2) continue;
                if (origTab != null && index == origTab.Index) origPane = panes.FirstOrDefault(HasFocus);
                foreach (var pane in panes)
                {
                    try { pane.SetFocus(); } catch (Exception e) { Server.Log("focus: pane SetFocus: " + e.Message); continue; }
                    var wait = Stopwatch.StartNew();
                    while (wait.ElapsedMilliseconds < 250)
                    {
                        if (headerShows(w, index))
                            return new Location { Window = w, TabIndex = index, Method = "marker-pane", WindowFocused = focused || GetForegroundWindow() == w };
                        Thread.Sleep(20);
                    }
                    mark();
                }
            }
            // Not found: put the user's tab and pane back.
            try
            {
                if (origTab != null)
                {
                    Select(Tabs(w)[origTab.Index]);
                    WaitTabs(w, origTab.Index);
                    origPane?.SetFocus();
                }
            }
            catch { }
            return null;
        }

        private static bool HasFocus(AutomationElement e)
        {
            try { return (bool)e.GetCachedPropertyValue(AutomationElement.HasKeyboardFocusProperty); } catch { return false; }
        }

        /// <summary>Focuses the window, tab and pane hosting the console of <paramref name="pid"/>.</summary>
        public static object Focus(int pid)
        {
            var sw = Stopwatch.StartNew();
            var loc = Locate(pid, true);
            bool ok = Windows.ForceForeground(loc.Window) || loc.WindowFocused;
            bool tabSelected = loc.TabIndex.HasValue;
            return FocusResult(ok, tabSelected, loc.Window, loc.TabIndex, loc.Method, sw);
        }

        private static object FocusResult(bool windowFocused, bool tabSelected, IntPtr window, int? tabIndex, string method, Stopwatch sw)
        {
            if (!windowFocused) Server.Log("focus: Windows refused the foreground change for " + Windows.Id(window));
            return Json.Obj("windowFocused", windowFocused, "tabSelected", tabSelected, "windowId", Windows.Id(window),
                "tabIndex", tabIndex.HasValue ? (object)tabIndex.Value : null, "method", method, "elapsedMs", (int)sw.ElapsedMilliseconds);
        }

        // ------------------------------------------------------------------ open
        public static object Open(string command, string cwd, string placement, string profile, string title)
        {
            if (placement != "tab" && placement != "window") throw new BridgeException(BridgeException.BadRequest, "placement must be tab or window");
            string wt = CommandLine.FindOnPath("wt.exe");
            if (wt == null) throw new BridgeException(BridgeException.NotSupported, "wt.exe was not found on PATH");
            var args = new StringBuilder();
            args.Append("-w ").Append(placement == "window" ? "new" : "0").Append(" new-tab");
            if (!string.IsNullOrEmpty(profile)) args.Append(" --profile ").Append(CommandLine.Quote(profile));
            if (!string.IsNullOrEmpty(cwd)) args.Append(" --startingDirectory ").Append(CommandLine.Quote(cwd.EndsWith("\\") && cwd.Length > 3 ? cwd.TrimEnd('\\') : cwd));
            if (!string.IsNullOrEmpty(title)) args.Append(" --title ").Append(CommandLine.Quote(EscapeWt(title)));
            if (!string.IsNullOrWhiteSpace(command)) args.Append(" -- ").Append(EscapeWt(command.Trim()));
            var psi = new ProcessStartInfo(wt, args.ToString()) { UseShellExecute = false, CreateNoWindow = true };
            if (!string.IsNullOrEmpty(cwd) && System.IO.Directory.Exists(cwd)) psi.WorkingDirectory = cwd;
            // Windows Terminal gives the new tab the environment of the wt.exe caller: strip the markers of
            // the Claude Code session the hub may be running in, so the new session is a normal one.
            var removed = SessionEnvironment.Clean(psi.EnvironmentVariables);
            if (removed.Count > 0) Server.Log("open: removed inherited session variables: " + string.Join(", ", removed));
            // Never let wt.exe inherit a console the bridge might be attached to.
            lock (ConsoleSession.Lock)
            {
                try { Process.Start(psi)?.Dispose(); }
                catch (Exception e) { throw new BridgeException(BridgeException.Failed, "Could not start wt.exe: " + e.Message); }
            }
            return Json.Obj("commandLine", "wt.exe " + args, "removedEnvironment", removed.Cast<object>().ToList());
        }

        /// <summary>wt.exe treats ";" as a command separator; "\;" passes it through.</summary>
        private static string EscapeWt(string s) => s.Replace("\\;", "\u0001").Replace(";", "\\;").Replace("\u0001", "\\;");

        // ------------------------------------------------------------------ scroll
        /// <summary>
        /// Scrolls the terminal viewport (Windows Terminal's own scrollback; the console cannot do this).
        /// Each visible pane exposes its vertical ScrollBar to UI Automation; the bridge invokes its line and
        /// page buttons, or sets its value for "end", which works without focusing the window. With a target
        /// pid, the target's tab is selected first (the window is not brought to the front). Without one, the
        /// focused pane of the foreground (or most recent) terminal window scrolls.
        /// Fallback when the scroll bar is not exposed: if a terminal window is in the foreground, the default
        /// scroll key bindings (Ctrl+Shift+Up/Down/PgUp/PgDn/Home/End) as global keys.
        /// </summary>
        public static object Scroll(int pid, string direction, string amount)
        {
            if (direction != "up" && direction != "down") throw new BridgeException(BridgeException.BadRequest, "direction must be up or down");
            if (amount != "line" && amount != "page" && amount != "end") throw new BridgeException(BridgeException.BadRequest, "amount must be line, page or end");
            IntPtr window;
            AutomationElement pane = null;
            if (pid > 0)
            {
                var loc = Locate(pid, false);
                if (loc.Conhost) throw new BridgeException(BridgeException.NotSupported, "Scrolling a classic console window is not supported");
                if (!loc.TabIndex.HasValue) throw new BridgeException(BridgeException.NotSupported, "The tab of process " + pid + " could not be identified (inactive split pane or renamed tab)");
                window = loc.Window;
                // The header showed the marker, so the target is the tab's active pane.
                var panes = Panes(window);
                pane = panes.Count == 1 ? panes[0] : panes.FirstOrDefault(HasFocus);
                if (pane == null) throw new BridgeException(BridgeException.NotSupported, "The tab of process " + pid + " is split and its active pane is not known");
            }
            else
            {
                window = Windows.CurrentTerminalWindow();
                if (window == IntPtr.Zero) throw new BridgeException(BridgeException.TargetNotFound, "No terminal window");
                pane = ActivePane(Panes(window));
            }

            if (pane != null && ScrollPane(pane, direction, amount))
            {
                double value = double.NaN, max = double.NaN;
                try
                {
                    var bar = pane.FindFirst(TreeScope.Descendants, ScrollBarCond);
                    object rp;
                    if (bar != null && bar.TryGetCurrentPattern(RangeValuePattern.Pattern, out rp))
                    {
                        value = ((RangeValuePattern)rp).Current.Value;
                        max = ((RangeValuePattern)rp).Current.Maximum;
                    }
                }
                catch { }
                return Json.Obj("method", "scrollbar", "windowId", Windows.Id(window), "value", value, "maximum", max);
            }

            if (GetForegroundWindow() != window)
                throw new BridgeException(BridgeException.NotSupported, "The pane's scroll bar is not accessible and the terminal is not in the foreground");
            string key = amount == "line" ? (direction == "up" ? "up" : "down")
                : amount == "page" ? (direction == "up" ? "pageup" : "pagedown")
                : (direction == "up" ? "home" : "end");
            GlobalKeys.Send(new List<string> { "ctrl+shift+" + key }, "tap", 0);
            return Json.Obj("method", "keybinding", "keys", "ctrl+shift+" + key, "windowId", Windows.Id(window));
        }

        private static AutomationElement ActivePane(List<AutomationElement> panes)
        {
            if (panes.Count == 0) return null;
            foreach (var p in panes)
            {
                try { if ((bool)p.GetCachedPropertyValue(AutomationElement.HasKeyboardFocusProperty)) return p; } catch { }
            }
            return panes[0];
        }

        private static readonly PropertyCondition ScrollBarCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ScrollBar);

        private static bool ScrollPane(AutomationElement pane, string direction, string amount)
        {
            AutomationElement bar;
            try { bar = pane.FindFirst(TreeScope.Descendants, ScrollBarCond); }
            catch (Exception e) { Server.Log("scroll: " + e.Message); return false; }
            if (bar == null) return false;
            try
            {
                if (amount == "end")
                {
                    object rp;
                    if (bar.TryGetCurrentPattern(RangeValuePattern.Pattern, out rp))
                    {
                        var range = (RangeValuePattern)rp;
                        if (!range.Current.IsReadOnly)
                        {
                            range.SetValue(direction == "up" ? range.Current.Minimum : range.Current.Maximum);
                            return true;
                        }
                    }
                    // Read-only range: page repeatedly until the value stops changing.
                    for (int i = 0; i < 500; i++)
                    {
                        double before = range0(bar);
                        if (!InvokeButton(bar, direction == "up" ? "VerticalLargeDecrease" : "VerticalLargeIncrease")) return i > 0;
                        if (range0(bar) == before) break;
                    }
                    return true;
                }
                // Setting the value does not move the keyboard focus (invoking the buttons activates the window).
                object vp;
                if (bar.TryGetCurrentPattern(RangeValuePattern.Pattern, out vp) && !((RangeValuePattern)vp).Current.IsReadOnly)
                {
                    var r = (RangeValuePattern)vp;
                    double step = amount == "line" ? Math.Max(1, r.Current.SmallChange) : Math.Max(1, r.Current.LargeChange);
                    double target = r.Current.Value + (direction == "up" ? -step : step);
                    r.SetValue(Math.Max(r.Current.Minimum, Math.Min(r.Current.Maximum, target)));
                    return true;
                }
                string id = amount == "line"
                    ? (direction == "up" ? "VerticalSmallDecrease" : "VerticalSmallIncrease")
                    : (direction == "up" ? "VerticalLargeDecrease" : "VerticalLargeIncrease");
                return InvokeButton(bar, id);
            }
            catch (Exception e)
            {
                Server.Log("scroll: " + e.Message);
                return false;
            }
        }

        private static double range0(AutomationElement bar)
        {
            object rp;
            return bar.TryGetCurrentPattern(RangeValuePattern.Pattern, out rp) ? ((RangeValuePattern)rp).Current.Value : double.NaN;
        }

        private static bool InvokeButton(AutomationElement bar, string automationId)
        {
            var b = bar.FindFirst(TreeScope.Children, new PropertyCondition(AutomationElement.AutomationIdProperty, automationId));
            object ip;
            if (b == null || !b.TryGetCurrentPattern(InvokePattern.Pattern, out ip)) return false;
            ((InvokePattern)ip).Invoke();
            return true;
        }

        // ------------------------------------------------------------------ diagnostics
        public static object DumpUia(IntPtr hwnd, int maxDepth)
        {
            var root = AutomationElement.FromHandle(hwnd);
            var lines = new List<object>();
            Walk(TreeWalker.ControlViewWalker, root, 0, maxDepth, lines);
            return lines;
        }

        private static void Walk(TreeWalker walker, AutomationElement e, int depth, int maxDepth, List<object> lines)
        {
            if (lines.Count > 400) return;
            string patterns = "";
            try { patterns = string.Join(",", e.GetSupportedPatterns().Select(p => p.ProgrammaticName.Replace("PatternIdentifiers.Pattern", ""))); } catch { }
            lines.Add(new string(' ', depth * 2) + e.Current.ControlType.ProgrammaticName.Replace("ControlType.", "") + " \"" + e.Current.Name + "\" class=" + e.Current.ClassName + " aid=" + e.Current.AutomationId + " [" + patterns + "]");
            if (depth >= maxDepth) return;
            var child = walker.GetFirstChild(e);
            while (child != null)
            {
                Walk(walker, child, depth + 1, maxDepth, lines);
                child = walker.GetNextSibling(child);
            }
        }
    }
}
