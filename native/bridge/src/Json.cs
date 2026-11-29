using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace HatBridge
{
    /// <summary>
    /// Minimal JSON: parse to Dictionary&lt;string, object&gt; / List&lt;object&gt; / string / double / bool / null,
    /// serialize the same plus int, long and anonymous-free helpers. No external dependencies.
    /// </summary>
    internal static class Json
    {
        public static Dictionary<string, object> Obj(params object[] kv)
        {
            var d = new Dictionary<string, object>();
            for (int i = 0; i + 1 < kv.Length; i += 2) d[(string)kv[i]] = kv[i + 1];
            return d;
        }

        // ------------------------------------------------------------------ serialize
        public static string Serialize(object value)
        {
            var sb = new StringBuilder();
            Write(sb, value);
            return sb.ToString();
        }

        public static void Write(StringBuilder sb, object v)
        {
            if (v == null) { sb.Append("null"); return; }
            if (v is string s) { WriteString(sb, s); return; }
            if (v is bool b) { sb.Append(b ? "true" : "false"); return; }
            if (v is int i) { sb.Append(i.ToString(CultureInfo.InvariantCulture)); return; }
            if (v is long l) { sb.Append(l.ToString(CultureInfo.InvariantCulture)); return; }
            if (v is uint ui) { sb.Append(ui.ToString(CultureInfo.InvariantCulture)); return; }
            if (v is double d)
            {
                if (double.IsNaN(d) || double.IsInfinity(d)) sb.Append("null");
                else sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
                return;
            }
            if (v is RawJson raw) { sb.Append(raw.Text); return; }
            if (v is IDictionary<string, object> dict)
            {
                sb.Append('{');
                bool first = true;
                foreach (var kv in dict)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteString(sb, kv.Key);
                    sb.Append(':');
                    Write(sb, kv.Value);
                }
                sb.Append('}');
                return;
            }
            if (v is IEnumerable e)
            {
                sb.Append('[');
                bool first = true;
                foreach (var item in e)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    Write(sb, item);
                }
                sb.Append(']');
                return;
            }
            WriteString(sb, v.ToString());
        }

        public static void WriteString(StringBuilder sb, string s)
        {
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    default:
                        // Escape controls and the line/paragraph separators so a line stays one line everywhere.
                        if (c < 0x20 || c == (char)0x2028 || c == (char)0x2029 || c == 0x7f)
                            sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }

        public sealed class RawJson
        {
            public readonly string Text;
            public RawJson(string text) { Text = text; }
        }

        // ------------------------------------------------------------------ parse
        public static object Parse(string text)
        {
            int pos = 0;
            object v = ParseValue(text, ref pos, 0);
            SkipWs(text, ref pos);
            if (pos != text.Length) throw new FormatException("Trailing characters at " + pos);
            return v;
        }

        private static void SkipWs(string s, ref int p)
        {
            while (p < s.Length && (s[p] == ' ' || s[p] == '\t' || s[p] == '\r' || s[p] == '\n')) p++;
        }

        private static object ParseValue(string s, ref int p, int depth)
        {
            if (depth > 200) throw new FormatException("Too deep");
            SkipWs(s, ref p);
            if (p >= s.Length) throw new FormatException("Unexpected end");
            char c = s[p];
            if (c == '{')
            {
                p++;
                var d = new Dictionary<string, object>();
                SkipWs(s, ref p);
                if (p < s.Length && s[p] == '}') { p++; return d; }
                while (true)
                {
                    SkipWs(s, ref p);
                    if (p >= s.Length || s[p] != '"') throw new FormatException("Expected key at " + p);
                    string key = ParseString(s, ref p);
                    SkipWs(s, ref p);
                    if (p >= s.Length || s[p] != ':') throw new FormatException("Expected : at " + p);
                    p++;
                    d[key] = ParseValue(s, ref p, depth + 1);
                    SkipWs(s, ref p);
                    if (p >= s.Length) throw new FormatException("Unexpected end");
                    if (s[p] == ',') { p++; continue; }
                    if (s[p] == '}') { p++; return d; }
                    throw new FormatException("Expected , or } at " + p);
                }
            }
            if (c == '[')
            {
                p++;
                var list = new List<object>();
                SkipWs(s, ref p);
                if (p < s.Length && s[p] == ']') { p++; return list; }
                while (true)
                {
                    list.Add(ParseValue(s, ref p, depth + 1));
                    SkipWs(s, ref p);
                    if (p >= s.Length) throw new FormatException("Unexpected end");
                    if (s[p] == ',') { p++; continue; }
                    if (s[p] == ']') { p++; return list; }
                    throw new FormatException("Expected , or ] at " + p);
                }
            }
            if (c == '"') return ParseString(s, ref p);
            if (Match(s, ref p, "true")) return true;
            if (Match(s, ref p, "false")) return false;
            if (Match(s, ref p, "null")) return null;
            int start = p;
            if (p < s.Length && s[p] == '-') p++;
            while (p < s.Length && (char.IsDigit(s[p]) || s[p] == '.' || s[p] == 'e' || s[p] == 'E' || s[p] == '+' || s[p] == '-')) p++;
            if (start == p) throw new FormatException("Unexpected character at " + p);
            double num;
            if (!double.TryParse(s.Substring(start, p - start), NumberStyles.Float, CultureInfo.InvariantCulture, out num))
                throw new FormatException("Bad number at " + start);
            return num;
        }

        private static bool Match(string s, ref int p, string word)
        {
            if (string.CompareOrdinal(s, p, word, 0, word.Length) == 0) { p += word.Length; return true; }
            return false;
        }

        private static string ParseString(string s, ref int p)
        {
            p++; // opening quote
            var sb = new StringBuilder();
            while (true)
            {
                if (p >= s.Length) throw new FormatException("Unterminated string");
                char c = s[p++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (p >= s.Length) throw new FormatException("Bad escape");
                char e = s[p++];
                switch (e)
                {
                    case '"': sb.Append('"'); break;
                    case '\\': sb.Append('\\'); break;
                    case '/': sb.Append('/'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'u':
                        if (p + 4 > s.Length) throw new FormatException("Bad unicode escape");
                        sb.Append((char)int.Parse(s.Substring(p, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                        p += 4;
                        break;
                    default: throw new FormatException("Bad escape \\" + e);
                }
            }
        }

        // ------------------------------------------------------------------ accessors
        public static string Str(IDictionary<string, object> d, string key, string def = null)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v is string s ? s : def;
        }

        public static double Num(IDictionary<string, object> d, string key, double def)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v is double n ? n : def;
        }

        public static bool Bool(IDictionary<string, object> d, string key, bool def)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v is bool b ? b : def;
        }

        public static bool Has(IDictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v != null;
        }
    }

    /// <summary>
    /// Byte-level JSON syntax check (UTF-8). Used by `emit` to decide whether the agent's payload can be
    /// embedded verbatim. Linear, allocation free.
    /// </summary>
    internal static class JsonValidator
    {
        public static bool IsValid(byte[] b, int start, int end)
        {
            int p = start;
            if (!Value(b, ref p, end, 0)) return false;
            Ws(b, ref p, end);
            return p == end;
        }

        private static void Ws(byte[] b, ref int p, int end)
        {
            while (p < end && (b[p] == 0x20 || b[p] == 0x09 || b[p] == 0x0A || b[p] == 0x0D)) p++;
        }

        private static bool Value(byte[] b, ref int p, int end, int depth)
        {
            if (depth > 512) return false;
            Ws(b, ref p, end);
            if (p >= end) return false;
            byte c = b[p];
            switch (c)
            {
                case (byte)'{':
                    p++; Ws(b, ref p, end);
                    if (p < end && b[p] == '}') { p++; return true; }
                    while (true)
                    {
                        Ws(b, ref p, end);
                        if (p >= end || b[p] != '"' || !Str(b, ref p, end)) return false;
                        Ws(b, ref p, end);
                        if (p >= end || b[p] != ':') return false;
                        p++;
                        if (!Value(b, ref p, end, depth + 1)) return false;
                        Ws(b, ref p, end);
                        if (p >= end) return false;
                        if (b[p] == ',') { p++; continue; }
                        if (b[p] == '}') { p++; return true; }
                        return false;
                    }
                case (byte)'[':
                    p++; Ws(b, ref p, end);
                    if (p < end && b[p] == ']') { p++; return true; }
                    while (true)
                    {
                        if (!Value(b, ref p, end, depth + 1)) return false;
                        Ws(b, ref p, end);
                        if (p >= end) return false;
                        if (b[p] == ',') { p++; continue; }
                        if (b[p] == ']') { p++; return true; }
                        return false;
                    }
                case (byte)'"':
                    return Str(b, ref p, end);
                case (byte)'t': return Lit(b, ref p, end, "true");
                case (byte)'f': return Lit(b, ref p, end, "false");
                case (byte)'n': return Lit(b, ref p, end, "null");
                default:
                    return Number(b, ref p, end);
            }
        }

        private static bool Lit(byte[] b, ref int p, int end, string w)
        {
            if (p + w.Length > end) return false;
            for (int i = 0; i < w.Length; i++) if (b[p + i] != w[i]) return false;
            p += w.Length;
            return true;
        }

        private static bool Str(byte[] b, ref int p, int end)
        {
            p++;
            while (p < end)
            {
                byte c = b[p++];
                if (c == '"') return true;
                if (c < 0x20) return false;
                if (c == '\\')
                {
                    if (p >= end) return false;
                    byte e = b[p++];
                    if (e == 'u')
                    {
                        if (p + 4 > end) return false;
                        for (int i = 0; i < 4; i++)
                        {
                            byte h = b[p + i];
                            bool hex = (h >= '0' && h <= '9') || (h >= 'a' && h <= 'f') || (h >= 'A' && h <= 'F');
                            if (!hex) return false;
                        }
                        p += 4;
                    }
                    else if (e != '"' && e != '\\' && e != '/' && e != 'b' && e != 'f' && e != 'n' && e != 'r' && e != 't') return false;
                }
            }
            return false;
        }

        private static bool Number(byte[] b, ref int p, int end)
        {
            int s = p;
            if (p < end && b[p] == '-') p++;
            if (p >= end) return false;
            if (b[p] == '0') p++;
            else if (b[p] >= '1' && b[p] <= '9') { while (p < end && b[p] >= '0' && b[p] <= '9') p++; }
            else return false;
            if (p < end && b[p] == '.')
            {
                p++;
                int d = p;
                while (p < end && b[p] >= '0' && b[p] <= '9') p++;
                if (p == d) return false;
            }
            if (p < end && (b[p] == 'e' || b[p] == 'E'))
            {
                p++;
                if (p < end && (b[p] == '+' || b[p] == '-')) p++;
                int d = p;
                while (p < end && b[p] >= '0' && b[p] <= '9') p++;
                if (p == d) return false;
            }
            return p > s;
        }
    }
}
