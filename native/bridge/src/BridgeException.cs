using System;

namespace HatBridge
{
    /// <summary>An error with one of the TerminalErrorCode values of the protocol.</summary>
    internal sealed class BridgeException : Exception
    {
        public const string Unavailable = "unavailable";
        public const string TargetNotFound = "target-not-found";
        public const string AccessDenied = "access-denied";
        public const string NotSupported = "not-supported";
        public const string Timeout = "timeout";
        public const string Failed = "failed";
        public const string BadRequest = "bad-request";

        public string Code { get; }

        public BridgeException(string code, string message) : base(message)
        {
            Code = code;
        }
    }
}
