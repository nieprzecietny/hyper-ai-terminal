using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace HatBridge
{
    internal static class Program
    {
        [MTAThread]
        private static int Main(string[] argv)
        {
            string cmd = argv.Length > 0 ? argv[0].ToLowerInvariant() : "";
            // The hook paths come first and touch as little as possible.
            if (cmd == "emit") return Emitter.RunEmit(argv);
            if (cmd == "statusline") return Emitter.RunStatusline(argv);

            Native.SetErrorMode(Native.SEM_FAILCRITICALERRORS | Native.SEM_NOGPFAULTERRORBOX | Native.SEM_NOOPENFILEERRORBOX);
            if (cmd == "serve") return Server.Run();

            var args = new Args(argv);
            try
            {
                switch (cmd)
                {
                    case "readkeys": return TestReader.Run(args);
                    case "pipe-name": Console.Out.WriteLine(PipeName.Resolve(args.Get("pipe", null))); return 0;
                    case "version": Console.Out.WriteLine(Server.Version); return 0;
                    case "":
                    case "help":
                    case "--help":
                        Usage();
                        return 0;
                    default:
                        DebugCommands.Prepare();
                        return DebugCommands.Run(args);
                }
            }
            catch (Exception e)
            {
                string code = e is BridgeException be ? be.Code : BridgeException.Failed;
                DebugCommands.Print(Json.Serialize(Json.Obj("ok", false, "error", Json.Obj("code", code, "message", e.Message))));
                return 1;
            }
        }

        public static void Usage()
        {
            Console.Out.WriteLine(@"hat-bridge " + Server.Version + @" - Hyper AI Terminal native bridge

Hook commands (silent, always exit 0):
  emit --agent <id> --kind <kind> [--payload-arg <json>] [--pipe <name>] [--wait <ms>]
  statusline --agent <id> [--pipe <name>] [-- <original command> [args...]]

Long-lived:
  serve                       JSON lines on stdin/stdout (see README.md)

Debug commands (print JSON):
  list-windows                terminal windows and their tabs
  console-info --pid <pid>    title, window and process list of a console
  focus --pid <pid>           focus the window and tab hosting a console
  send-keys --pid <pid> <chord> [chord...]
  send-text --pid <pid> --text <text>
  send-paste --pid <pid> --text <text>
  select-tab --window <id> --index <n>
  focus-window --window <id>
  cycle-tab --delta <n>       cycle-window --delta <n>
  open [--placement tab|window] [--cwd <dir>] [--profile <name>] [--title <t>] [-- <command...>]
  scroll [--pid <pid>] --direction up|down --amount line|page|end
  global-keys --phase tap|down|up <chord> [chord...]
  is-alive --pid <pid>
  find-processes --name <image.exe>   pid, parent, start time, current directory, command line
  pipe-name [--pipe <name>]   version

Test and diagnostic helpers (use only on consoles and windows you started):
  readkeys --out <file> [--mode classic|vtrecords|vt|line] [--seconds N] [--title T]
  read-screen --pid <pid>     set-title --pid <pid> --title <t>
  send-records --pid <pid> --file <records.json>
  foreground                  activate --window <id>      minimize --window <id>
  uia-dump --window <id> [--depth N]");
        }
    }
}
