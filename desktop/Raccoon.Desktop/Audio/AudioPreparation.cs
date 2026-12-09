using System.Buffers.Binary;
using System.Runtime.InteropServices;

namespace Raccoon.Desktop.Audio;

internal enum Signal { Unavailable, OpenWaiting, SignalDetected }
internal sealed record TrackCheck(Track Track, Signal State, int SampleMs, double Rms, double Peak, int ClippedSamples, int Gaps, string? Error);
internal sealed record PreparationResult(string WindowsVersion, CaptureTarget Microphone, CaptureTarget Remote,
    TrackCheck MicrophoneCheck, TrackCheck RemoteCheck, DateTimeOffset TestedAt);

internal static class AudioPreparation
{
    public static async Task<PreparationResult> Check(CaptureTarget microphone, CaptureTarget remote, CancellationToken ct)
    {
        if (microphone.Track != Track.LocalMic || remote.Track is not (Track.RemoteApp or Track.RemoteDevice))
            throw new ArgumentException("双轨会前检测需要明确选择输入和会议声音范围");
        var origin = CaptureSource.ClockUs;
        var checks = await Task.WhenAll(CheckTrack(microphone, origin, ct), CheckTrack(remote, origin, ct));
        return new(Environment.OSVersion.Version.ToString(), microphone, remote, checks[0], checks[1], DateTimeOffset.UtcNow);
    }

    internal static async Task<TrackCheck> CheckTrack(CaptureTarget target, long originUs, CancellationToken ct)
    {
        using var window = CancellationTokenSource.CreateLinkedTokenSource(ct);
        window.CancelAfter(TimeSpan.FromSeconds(7));
        var meter = new Meter(window);
        string? error = null;
        try { await new AudioPipeline().Run(Guid.Empty, target, originUs, 1, meter, window.Token).ConfigureAwait(false); }
        catch (OperationCanceledException) when (window.IsCancellationRequested) { ct.ThrowIfCancellationRequested(); }
        catch (CaptureFailure e) { error = e.Code; }
        catch (COMException e) { error = $"WASAPI 0x{e.HResult:X8}"; }
        catch (TimeoutException) { error = "OPEN_TIMEOUT"; }
        catch (NotSupportedException) { error = "FORMAT_NOT_SUPPORTED"; }
        ct.ThrowIfCancellationRequested();
        if (!meter.Opened && error is null) error = "OPEN_TIMEOUT";
        return new(target.Track, error is not null ? Signal.Unavailable :
                meter.ActiveSamples >= AudioFrame.SampleRate / 20 ? Signal.SignalDetected : Signal.OpenWaiting,
            (int)(meter.SampleCount * 1000L / AudioFrame.SampleRate), meter.Rms, meter.Peak, meter.Clipping, meter.Gaps, error);
    }

    private sealed class Meter(CancellationTokenSource window) : IAudioSink
    {
        internal bool Opened;
        internal int SampleCount, ActiveSamples, Clipping, Gaps;
        internal double Peak;
        private double _sum;
        internal double Rms => SampleCount == 0 ? 0 : Math.Sqrt(_sum / SampleCount);

        public ValueTask FormatOpened(Track track, SampleFormat format, CancellationToken ct)
        {
            Opened = true;
            window.CancelAfter(TimeSpan.FromSeconds(3));
            return ValueTask.CompletedTask;
        }
        public ValueTask Frame(AudioFrame frame, CancellationToken ct)
        {
            for (int i = 0; i < frame.Pcm.Length; i += 2)
            {
                var value = BinaryPrimitives.ReadInt16LittleEndian(frame.Pcm.AsSpan(i, 2)) / 32768.0;
                var abs = Math.Abs(value);
                _sum += value * value;
                Peak = Math.Max(Peak, abs);
                if (abs >= 0.004) ActiveSamples++;
                if (abs >= 0.99) Clipping++;
                SampleCount++;
            }
            return ValueTask.CompletedTask;
        }
        public ValueTask Gap(AudioGap gap, CancellationToken ct) { Gaps++; return ValueTask.CompletedTask; }
    }
}
