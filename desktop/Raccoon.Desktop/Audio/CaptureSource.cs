using System.Buffers;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Raccoon.Desktop.Audio;

internal enum Track { LocalMic, RemoteApp, RemoteDevice }
internal sealed record CaptureTarget(Track Track, string? EndpointId, MeetingApp? App)
{
    public static CaptureTarget Microphone(Endpoint e) => new(Track.LocalMic, e.Id, null);
    public static CaptureTarget Output(Endpoint e) => new(Track.RemoteDevice, e.Id, null);
    public static CaptureTarget Process(MeetingApp app) => new(Track.RemoteApp, null, app);
}
internal readonly record struct SampleFormat(int Rate, int Channels, int Stride, int Bits, bool Float, int ValidBits)
{
    internal static SampleFormat Read(IntPtr pointer)
    {
        var f = Marshal.PtrToStructure<Wasapi.WaveFormat>(pointer);
        var subtype = f.Tag == 3 ? Wasapi.Float : f.Tag == 1 ? Wasapi.Pcm : Guid.Empty;
        var validBits = f.Bits;
        if (f.Tag == 0xfffe && f.Extra >= 22)
        {
            subtype = Marshal.PtrToStructure<Guid>(IntPtr.Add(pointer, 24));
            validBits = (ushort)Marshal.ReadInt16(pointer, 18);
            if (validBits == 0) validBits = f.Bits;
        }
        if (f.Rate is < 8000 or > 384000 || f.Channels is < 1 or > 32 || validBits == 0 || validBits > f.Bits ||
            f.BlockAlign != f.Channels * (f.Bits / 8) ||
            !(subtype == Wasapi.Float && f.Bits == 32 || subtype == Wasapi.Pcm && f.Bits is 8 or 16 or 24 or 32))
            throw new NotSupportedException("当前音频采样格式不受支持");
        return new((int)f.Rate, f.Channels, f.BlockAlign, f.Bits, subtype == Wasapi.Float, validBits);
    }
}
internal sealed record RawAudio(byte[]? Bytes, int Frames, long TimeUs, ulong DevicePosition, uint Flags)
{
    internal void Return()
    { if (Bytes is not null) ArrayPool<byte>.Shared.Return(Bytes, clearArray: true); }
}
internal sealed class CaptureFailure(string code, string message) : Exception(message)
{
    internal string Code => code;
}

internal static class CaptureSource
{
    internal const int MaxRawBytes = 8 * 1024 * 1024;
    internal static long ClockUs => (long)((Int128)Stopwatch.GetTimestamp() * 1_000_000 / Stopwatch.Frequency);
    internal static bool SupportsProcessLoopback => OperatingSystem.IsWindowsVersionAtLeast(10, 0, 20348);

    internal static Task Capture(CaptureTarget target, Action<SampleFormat> started, Action<RawAudio> enqueue, CancellationToken ct)
    {
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var worker = new Thread(() =>
        {
            try { Run(target, started, enqueue, ct); done.TrySetResult(); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { done.TrySetResult(); }
            catch (Exception e) { done.TrySetException(e); }
        }) { IsBackground = true, Name = "Raccoon WASAPI " + target.Track };
        worker.SetApartmentState(ApartmentState.MTA);
        worker.Start();
        return done.Task;
    }

    private static void Run(CaptureTarget target, Action<SampleFormat> started, Action<RawAudio> enqueue, CancellationToken ct)
    {
        Wasapi.Check(Wasapi.CoInitializeEx(IntPtr.Zero, 0));
        IMMDeviceEnumerator? enumerator = null;
        IMMDevice? device = null;
        IAudioClient? client = null;
        IAudioCaptureClient? capture = null;
        IntPtr wave = IntPtr.Zero;
        using var ready = new EventWaitHandle(false, EventResetMode.AutoReset);
        bool active = false;
        try
        {
            ct.ThrowIfCancellationRequested();
            uint flags = Wasapi.EventCallback;
            if (target.Track == Track.RemoteApp)
            {
                var app = target.App ?? throw new ArgumentException("请先选择会议软件");
                if (!SupportsProcessLoopback) throw new CaptureFailure("PROCESS_LOOPBACK_UNSUPPORTED", "Windows 版本不支持进程树采集");
                if (!AudioTargets.StillSame(app)) throw new CaptureFailure("TARGET_EXITED", "所选会议进程已退出");
                client = ActivateProcess(app.Pid, ct);
                if (!AudioTargets.StillSame(app)) throw new CaptureFailure("TARGET_EXITED", "所选会议进程已退出");
                // Process loopback in shared mode accepts an explicit PCM format.
                var format = new Wasapi.WaveFormat { Tag = 1, Channels = 2, Rate = 44100, Bits = 16, BlockAlign = 4, BytesPerSecond = 176400 };
                wave = Marshal.AllocCoTaskMem(Marshal.SizeOf<Wasapi.WaveFormat>());
                Marshal.StructureToPtr(format, wave, false);
                flags |= Wasapi.Loopback | Wasapi.AutoConvertPcm;
            }
            else
            {
                enumerator = Wasapi.Enumerator();
                Wasapi.Check(enumerator.GetDevice(target.EndpointId!, out device));
                Wasapi.Check(device.GetState(out var state));
                if (state != Wasapi.Active) throw new CaptureFailure("ENDPOINT_NOT_ACTIVE", "所选设备已断开");
                Wasapi.Check(device.Activate(in Wasapi.AudioClientId, 23, IntPtr.Zero, out var obj));
                client = (IAudioClient)obj;
                Wasapi.Check(client.GetMixFormat(out wave));
                if (target.Track == Track.RemoteDevice) flags |= Wasapi.Loopback;
            }
            var parsed = SampleFormat.Read(wave);
            Wasapi.Check(client.Initialize(0, flags, 0, 0, wave, IntPtr.Zero));
            Wasapi.Check(client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle()));
            Wasapi.Check(client.GetService(in Wasapi.CaptureClientId, out var service));
            capture = (IAudioCaptureClient)service;
            ct.ThrowIfCancellationRequested();
            Wasapi.Check(client.Start());
            active = true;
            started(parsed);
            var handles = new WaitHandle[] { ready, ct.WaitHandle };
            long lastCheck = 0;
            while (!ct.IsCancellationRequested)
            {
                var wake = WaitHandle.WaitAny(handles, 250);
                if (wake == 1) break;
                if (target.App is not null && ClockUs - lastCheck >= 1_000_000)
                {
                    lastCheck = ClockUs;
                    if (!AudioTargets.StillSame(target.App)) throw new CaptureFailure("TARGET_EXITED", "会议进程已退出，需重新选择");
                }
                // Poll as a watchdog as well: some render drivers signal only on first playback.
                Wasapi.Check(capture.GetNextPacketSize(out var packets));
                while (packets != 0 && !ct.IsCancellationRequested)
                {
                    Wasapi.Check(capture.GetBuffer(out var data, out var frames, out var packetFlags, out var position, out var qpc));
                    RawAudio? packet = null;
                    try
                    {
                        if (frames > parsed.Rate * 5 || (long)frames * parsed.Stride > MaxRawBytes)
                            throw new CaptureFailure("PACKET_TOO_LARGE", "音频缓冲异常");
                        if (frames > 0)
                        {
                            var bytes = checked((int)frames * parsed.Stride);
                            byte[]? rented = null;
                            if ((packetFlags & Wasapi.Silent) == 0)
                            {
                                rented = ArrayPool<byte>.Shared.Rent(bytes);
                                try { Marshal.Copy(data, rented, 0, bytes); }
                                catch { ArrayPool<byte>.Shared.Return(rented, true); throw; }
                            }
                            var time = qpc != 0 && (packetFlags & Wasapi.TimestampError) == 0
                                ? (long)(qpc / 10) : ClockUs - (long)frames * 1_000_000 / parsed.Rate;
                            packet = new(rented, (int)frames, time, position, packetFlags);
                        }
                    }
                    finally
                    {
                        var result = capture.ReleaseBuffer(frames);
                        if (result < 0) { packet?.Return(); Wasapi.Check(result); }
                    }
                    if (packet is not null) enqueue(packet);
                    Wasapi.Check(capture.GetNextPacketSize(out packets));
                }
            }
        }
        finally
        {
            if (active) client!.Stop();
            if (wave != IntPtr.Zero) Marshal.FreeCoTaskMem(wave);
            Wasapi.Release(capture); Wasapi.Release(client); Wasapi.Release(device); Wasapi.Release(enumerator);
            Wasapi.CoUninitialize();
        }
    }

    private static IAudioClient ActivateProcess(int pid, CancellationToken ct)
    {
        var callback = new LoopbackActivation();
        var parameters = Marshal.AllocCoTaskMem(12);
        var prop = Wasapi.NewPropVariant();
        IActivateAudioInterfaceAsyncOperation? operation = null;
        try
        {
            Marshal.WriteInt32(parameters, 0, 1); // AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
            Marshal.WriteInt32(parameters, 4, pid);
            Marshal.WriteInt32(parameters, 8, 0); // PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
            Marshal.WriteInt16(prop, 0, 65); // VT_BLOB
            Marshal.WriteInt32(prop, 8, 12);
            Marshal.WriteIntPtr(prop, IntPtr.Size == 8 ? 16 : 12, parameters);
            Wasapi.Check(Wasapi.ActivateAudioInterfaceAsync("VAD\\Process_Loopback", in Wasapi.AudioClientId, prop, callback, out operation));
            return callback.Claim(ct);
        }
        finally
        {
            Wasapi.Release(operation);
            Marshal.FreeCoTaskMem(prop);
            Marshal.FreeCoTaskMem(parameters);
        }
    }
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class LoopbackActivation : IActivateAudioInterfaceCompletionHandler, IAudioAgileObject
{
    private readonly TaskCompletionSource<IAudioClient> _completion = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly object _locked = new();
    private bool _abandoned;
    public int ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
    {
        object? client = null;
        try
        {
            Wasapi.Check(operation.GetActivateResult(out int result, out client!));
            Wasapi.Check(result);
            lock (_locked)
            {
                if (!_abandoned && _completion.TrySetResult((IAudioClient)client)) client = null;
            }
            return 0;
        }
        catch (Exception error)
        {
            lock (_locked) if (!_abandoned) _completion.TrySetException(error);
            return 0;
        }
        finally { Wasapi.Release(client); }
    }
    internal IAudioClient Claim(CancellationToken ct)
    {
        try { return _completion.Task.WaitAsync(TimeSpan.FromSeconds(5), ct).GetAwaiter().GetResult(); }
        catch
        {
            lock (_locked)
            {
                _abandoned = true;
                if (_completion.Task.IsCompletedSuccessfully) Wasapi.Release(_completion.Task.Result);
            }
            throw;
        }
    }
}
