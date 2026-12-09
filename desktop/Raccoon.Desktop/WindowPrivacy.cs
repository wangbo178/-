using System.Runtime.InteropServices;
using System.Windows.Interop;

namespace Raccoon.Desktop;

// Owns registrations on a single UI thread. A second registration lets us try
// a replacement before dropping a combination that already works.
internal sealed class WindowPrivacy : IDisposable
{
    internal const int HotKeyMessage = 0x0312;
    internal const int DisplayChange = 0x007E;
    internal const int DpiChange = 0x02E0;
    private const uint ExcludeFromCapture = 0x11, ControlShiftNoRepeat = 0x4006;
    internal static readonly string[] Choices = ["Ctrl+Shift+F8", "Ctrl+Shift+F9", "Ctrl+Shift+F10", "Ctrl+Shift+F11"];
    private readonly HwndSource _source;
    private readonly Action _toggle;
    private readonly Action _recheck;
    private int _active;
    private int _staged;
    private string? _stagedShortcut;

    internal WindowPrivacy(HwndSource source, Action toggle, Action recheck)
    {
        (_source, _toggle, _recheck) = (source, toggle, recheck);
        _source.AddHook(Messages);
    }

    internal string? Shortcut { get; private set; }
    internal bool TryShortcut(string shortcut)
    {
        if (!StageShortcut(shortcut)) return false;
        CommitShortcut();
        return true;
    }
    internal bool StageShortcut(string shortcut)
    {
        CancelShortcut();
        if (Shortcut == shortcut) return true;
        var index = Array.IndexOf(Choices, shortcut);
        if (index < 0) return false;
        var id = _active == 1 ? 2 : 1;
        if (!RegisterHotKey(_source.Handle, id, ControlShiftNoRepeat, (uint)(0x77 + index))) return false;
        _staged = id;
        _stagedShortcut = shortcut;
        return true;
    }
    internal void CommitShortcut()
    {
        if (_staged == 0) return;
        if (_active != 0) _ = UnregisterHotKey(_source.Handle, _active);
        _active = _staged;
        Shortcut = _stagedShortcut;
        _staged = 0;
        _stagedShortcut = null;
    }
    internal void CancelShortcut()
    {
        if (_staged != 0 && !_source.IsDisposed) _ = UnregisterHotKey(_source.Handle, _staged);
        _staged = 0;
        _stagedShortcut = null;
    }

    internal bool CheckProtection() => CheckProtection(_source.Handle);
    internal static bool CheckProtection(nint handle) =>
        OperatingSystem.IsWindowsVersionAtLeast(10, 0, 19041) && handle != IntPtr.Zero &&
        SetWindowDisplayAffinity(handle, ExcludeFromCapture) &&
        GetWindowDisplayAffinity(handle, out var applied) && applied == ExcludeFromCapture;

    private nint Messages(nint hwnd, int msg, nint wParam, nint lParam, ref bool handled)
    {
        if (msg == HotKeyMessage && _active != 0 && wParam == _active)
        {
            handled = true;
            _toggle();
        }
        else if (msg is DisplayChange or DpiChange) _recheck();
        return 0;
    }

    internal bool ProbeMessage()
    {
        if (_active == 0) return false;
        SendMessage(_source.Handle, HotKeyMessage, _active, 0);
        return true;
    }

    public void Dispose()
    {
        CancelShortcut();
        if (!_source.IsDisposed)
        {
            if (_active != 0) _ = UnregisterHotKey(_source.Handle, _active);
            _source.RemoveHook(Messages);
        }
        _active = 0;
        Shortcut = null;
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool RegisterHotKey(nint hWnd, int id, uint modifiers, uint key);
    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnregisterHotKey(nint hWnd, int id);
    [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowDisplayAffinity(nint hWnd, uint affinity);
    [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowDisplayAffinity(nint hWnd, out uint affinity);
    [DllImport("user32.dll", EntryPoint = "SendMessageW", ExactSpelling = true)]
    private static extern nint SendMessage(nint hWnd, uint msg, nint wParam, nint lParam);
}
