using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace Raccoon.Desktop.Audio;

internal sealed record Endpoint(string Id, string Name, bool Console, bool Communications)
{
    public string Display => Name + (Console ? " · 系统默认" : "") + (Communications ? " · 通讯默认" : "");
}
internal sealed record MeetingApp(string App, int Pid, DateTime StartedUtc, string Path, int Children, string Publisher,
    bool HasWindow = false, bool HasRenderSession = false)
{
    public string Display => $"{App} · PID {Pid} · {Children} 个子进程" + (HasRenderSession ? " · 有播放会话" : HasWindow ? " · 有窗口" : "");
}

internal static class AudioTargets
{
    public static Endpoint[] Endpoints(uint flow)
    {
        Wasapi.Check(Wasapi.CoInitializeEx(IntPtr.Zero, 0));
        IMMDeviceEnumerator? enumerator = null;
        IMMDeviceCollection? devices = null;
        try
        {
            enumerator = Wasapi.Enumerator();
            var console = DefaultId(enumerator, flow, 0);
            var communications = DefaultId(enumerator, flow, 2);
            Wasapi.Check(enumerator.EnumAudioEndpoints(flow, Wasapi.Active, out devices));
            Wasapi.Check(devices.GetCount(out var count));
            List<Endpoint> result = [];
            for (uint i = 0; i < count; ++i)
            {
                IMMDevice? device = null;
                try
                {
                    Wasapi.Check(devices.Item(i, out device));
                    Wasapi.Check(device.GetId(out var id));
                    result.Add(new(id, Name(device), id == console, id == communications));
                }
                catch (COMException) { /* The endpoint may have been unplugged during enumeration. */ }
                finally { Wasapi.Release(device); }
            }
            return [.. result.OrderByDescending(d => d.Communications).ThenByDescending(d => d.Console).ThenBy(d => d.Name)];
        }
        finally { Wasapi.Release(devices); Wasapi.Release(enumerator); Wasapi.CoUninitialize(); }
    }

    private static string? DefaultId(IMMDeviceEnumerator enumerator, uint flow, uint role)
    {
        if (enumerator.GetDefaultAudioEndpoint(flow, role, out var device) < 0) return null;
        try { return device.GetId(out var id) >= 0 ? id : null; }
        finally { Wasapi.Release(device); }
    }

    private static string Name(IMMDevice device)
    {
        if (device.OpenPropertyStore(0, out var store) < 0) return "音频端点";
        var data = Wasapi.NewPropVariant();
        try
        {
            return store.GetValue(new(Wasapi.PropertyFriendlyName, 14), data) >= 0 && Marshal.ReadInt16(data) == 31
                ? Marshal.PtrToStringUni(Marshal.ReadIntPtr(data, 8)) ?? "音频端点" : "音频端点";
        }
        finally { Wasapi.PropVariantClear(data); Marshal.FreeCoTaskMem(data); Wasapi.Release(store); }
    }

    public static MeetingApp[] MeetingApps(CancellationToken ct, AudioDiscoveryRules? rules = null)
    {
        using var own = Process.GetCurrentProcess();
        using var identity = WindowsIdentity.GetCurrent();
        var tree = ProcessTree();
        var publishers = new Dictionary<string, ImageIdentity?>(StringComparer.OrdinalIgnoreCase);
        var found = new Dictionary<int, MeetingApp>();
        foreach (var entry in tree.Values)
        {
            ct.ThrowIfCancellationRequested();
            var imageName = Path.GetFileNameWithoutExtension(entry.Exe);
            var rule = (rules ?? AudioDiscoveryRules.BuiltIn).Find(imageName);
            if (rule is null) continue;
            try
            {
                using var process = Process.GetProcessById(entry.Pid);
                if (process.SessionId != own.SessionId || !SameUser(process, identity.User)) continue;
                var path = process.MainModule?.FileName;
                if (path is null || !string.Equals(imageName, Path.GetFileNameWithoutExtension(path), StringComparison.OrdinalIgnoreCase)) continue;
                if (!publishers.TryGetValue(path, out var publisher)) publishers[path] = publisher = VerifiedPublisher(path);
                if (publisher is null || !rule.Accepts(imageName, publisher.Publisher, publisher.OriginalFilename)) continue;
                found[entry.Pid] = new(rule.Label, entry.Pid, process.StartTime.ToUniversalTime(), path, 0, publisher.Publisher, process.MainWindowHandle != IntPtr.Zero);
            }
            catch (Exception e) when (e is Win32Exception or InvalidOperationException or IOException or UnauthorizedAccessException or CryptographicException or ArgumentException) { }
        }
        var active = found.Count == 0 ? [] : ActiveRenderProcesses(ct);
        return [.. found.Values.Where(app => !Ancestors(app.Pid, tree).Any(pid =>
            found.TryGetValue(pid, out var parent) && parent.App == app.App && parent.StartedUtc <= app.StartedUtc))
            .Select(app =>
            {
                var children = tree.Keys.Where(pid => pid != app.Pid && Ancestors(pid, tree).Contains(app.Pid)).ToArray();
                return app with { Children = children.Length, HasRenderSession = active.Contains(app.Pid) || children.Any(active.Contains) };
            }).OrderBy(app => app.App).ThenByDescending(app => app.HasRenderSession).ThenByDescending(app => app.HasWindow).ThenBy(app => app.StartedUtc)];
    }

    internal static bool AllowedByRules(MeetingApp app, AudioDiscoveryRules rules)
    {
        var exe = Path.GetFileNameWithoutExtension(app.Path);
        var rule = rules.Find(exe);
        if (rule is null || app.App != rule.Label || !StillSame(app)) return false;
        try
        {
            using var candidate = Process.GetProcessById(app.Pid);
            using var own = Process.GetCurrentProcess();
            using var user = WindowsIdentity.GetCurrent();
            if (candidate.SessionId != own.SessionId || !SameUser(candidate, user.User)) return false;
            var identity = VerifiedPublisher(app.Path);
            return identity is not null && identity.Publisher == app.Publisher &&
                rule.Accepts(exe, identity.Publisher, identity.OriginalFilename);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or Win32Exception or CryptographicException or ArgumentException or InvalidOperationException)
        { return false; }
    }

    private static HashSet<int> ActiveRenderProcesses(CancellationToken ct)
    {
        Wasapi.Check(Wasapi.CoInitializeEx(IntPtr.Zero, 0));
        IMMDeviceEnumerator? mm = null;
        IMMDeviceCollection? devices = null;
        HashSet<int> result = [];
        try
        {
            mm = Wasapi.Enumerator();
            if (mm.EnumAudioEndpoints(Wasapi.Render, Wasapi.Active, out devices) < 0 || devices.GetCount(out uint count) < 0) return result;
            for (uint i = 0; i < count; i++)
            {
                ct.ThrowIfCancellationRequested();
                IMMDevice? device = null;
                object? manager = null;
                IAudioSessionEnumerator? sessions = null;
                try
                {
                    if (devices.Item(i, out device) < 0 || device.Activate(typeof(IAudioSessionManager2).GUID, 23, IntPtr.Zero, out manager) < 0 ||
                        ((IAudioSessionManager2)manager).GetSessionEnumerator(out sessions) < 0 || sessions.GetCount(out int sessionCount) < 0) continue;
                    for (int j = 0; j < sessionCount; j++)
                    {
                        object? session = null;
                        try
                        {
                            if (sessions.GetSession(j, out session) >= 0 && session is IAudioSessionControl2 control &&
                                control.GetState(out int state) >= 0 && state == 1 && control.GetProcessId(out uint pid) == 0 && pid > 0)
                                result.Add((int)pid);
                        }
                        finally { Wasapi.Release(session); }
                    }
                }
                catch (Exception ex) when (ex is COMException or InvalidCastException) { /* Activity is optional metadata. */ }
                finally { Wasapi.Release(sessions); Wasapi.Release(manager); Wasapi.Release(device); }
            }
            return result;
        }
        finally { Wasapi.Release(devices); Wasapi.Release(mm); Wasapi.CoUninitialize(); }
    }

    public static bool StillSame(MeetingApp app)
    {
        try
        {
            using var p = Process.GetProcessById(app.Pid);
            return !p.HasExited && p.StartTime.ToUniversalTime() == app.StartedUtc &&
                string.Equals(p.MainModule?.FileName, app.Path, StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception e) when (e is Win32Exception or InvalidOperationException or ArgumentException) { return false; }
    }

    private static IEnumerable<int> Ancestors(int pid, Dictionary<int, ProcessEntry> tree)
    {
        var visited = new HashSet<int> { pid };
        while (tree.TryGetValue(pid, out var item) && item.Parent > 0 && visited.Add(item.Parent))
        { yield return item.Parent; pid = item.Parent; }
    }
    private static Dictionary<int, ProcessEntry> ProcessTree()
    {
        using var handle = CreateToolhelp32Snapshot(2, 0);
        if (handle.IsInvalid) throw new Win32Exception();
        var data = new NativeEntry { Size = (uint)Marshal.SizeOf<NativeEntry>() };
        var entries = new Dictionary<int, ProcessEntry>();
        if (!Process32First(handle, ref data)) return entries;
        do { entries[data.Pid] = new(data.Pid, data.Parent, data.Exe); }
        while (Process32Next(handle, ref data));
        return entries;
    }
    private static bool SameUser(Process p, SecurityIdentifier? user)
    {
        if (user is null || !OpenProcessToken(p.SafeHandle, 8, out var token)) return false;
        using (token)
        using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
            return identity.User is { } sid && user.Equals(sid);
    }

    private sealed record ImageIdentity(string Publisher, string? OriginalFilename);
    private static ImageIdentity? VerifiedPublisher(string path)
    {
        using var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        var info = new TrustFile { Size = (uint)Marshal.SizeOf<TrustFile>(), Path = path, File = file.SafeFileHandle.DangerousGetHandle() };
        var pointer = Marshal.AllocHGlobal(Marshal.SizeOf<TrustFile>());
        Marshal.StructureToPtr(info, pointer, false);
        var trust = new TrustData { Size = (uint)Marshal.SizeOf<TrustData>(), UI = 2, Choice = 1, File = pointer, StateAction = 1, Flags = 0x1010 };
        var policy = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
        try
        {
            if (WinVerifyTrust(new IntPtr(-1), in policy, ref trust) != 0) return null;
            var provider = WTHelperProvDataFromStateData(trust.State);
            var signer = provider == IntPtr.Zero ? IntPtr.Zero : WTHelperGetProvSignerFromChain(provider, 0, false, 0);
            var leaf = signer == IntPtr.Zero ? IntPtr.Zero : WTHelperGetProvCertFromChain(signer, 0);
            if (leaf == IntPtr.Zero) return null;
            var ctx = Marshal.PtrToStructure<ProviderCert>(leaf).Certificate;
            if (ctx == IntPtr.Zero) return null;
            var encoded = Marshal.PtrToStructure<CertContext>(ctx);
            if (encoded.Length is 0 or > 65536 || encoded.Bytes == IntPtr.Zero) return null;
            var bytes = new byte[encoded.Length];
            Marshal.Copy(encoded.Bytes, bytes, 0, bytes.Length);
            using var cert = X509CertificateLoader.LoadCertificate(bytes);
            return new(cert.GetNameInfo(X509NameType.SimpleName, false), FileVersionInfo.GetVersionInfo(path).OriginalFilename);
        }
        finally
        {
            if (trust.State != IntPtr.Zero)
            {
                trust.StateAction = 2;
                WinVerifyTrust(new IntPtr(-1), in policy, ref trust);
            }
            Marshal.DestroyStructure<TrustFile>(pointer);
            Marshal.FreeHGlobal(pointer);
        }
    }

    private sealed record ProcessEntry(int Pid, int Parent, string Exe);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NativeEntry
    {
        internal uint Size, Usage;
        internal int Pid;
        internal UIntPtr DefaultHeap;
        internal uint Module, Threads;
        internal int Parent, Priority;
        internal uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string Exe;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct TrustFile { internal uint Size; [MarshalAs(UnmanagedType.LPWStr)] internal string Path; internal IntPtr File, KnownSubject; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProviderCert { internal uint Size; internal IntPtr Certificate; }
    [StructLayout(LayoutKind.Sequential)]
    private struct CertContext { internal uint Encoding; internal IntPtr Bytes; internal uint Length; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TrustData
    {
        internal uint Size;
        internal IntPtr Policy, Sip;
        internal uint UI, Revocation, Choice;
        internal IntPtr File;
        internal uint StateAction;
        internal IntPtr State, Url;
        internal uint Flags, UIContext;
        internal IntPtr SignatureSettings;
    }
    [DllImport("kernel32.dll", SetLastError = true)] private static extern SafeFileHandle CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", SetLastError = true)] private static extern bool Process32First(SafeFileHandle handle, ref NativeEntry entry);
    [DllImport("kernel32.dll", EntryPoint = "Process32NextW", SetLastError = true)] private static extern bool Process32Next(SafeFileHandle handle, ref NativeEntry entry);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(SafeProcessHandle process, uint access, out SafeAccessTokenHandle token);
    [DllImport("wintrust.dll", ExactSpelling = true)] private static extern int WinVerifyTrust(IntPtr window, in Guid action, ref TrustData data);
    [DllImport("wintrust.dll", ExactSpelling = true)] private static extern IntPtr WTHelperProvDataFromStateData(IntPtr state);
    [DllImport("wintrust.dll", ExactSpelling = true)] private static extern IntPtr WTHelperGetProvSignerFromChain(IntPtr provider, uint index,
        [MarshalAs(UnmanagedType.Bool)] bool countersigner, uint counterIndex);
    [DllImport("wintrust.dll", ExactSpelling = true)] private static extern IntPtr WTHelperGetProvCertFromChain(IntPtr signer, uint index);
}
