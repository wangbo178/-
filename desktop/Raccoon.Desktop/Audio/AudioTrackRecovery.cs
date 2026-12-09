using System.Buffers.Binary;
using System.Runtime.InteropServices;

namespace Raccoon.Desktop.Audio;

internal sealed record TrackPolicy(CaptureTarget Selected, bool FollowDefaultMicrophone, bool AllowSameAppRebind,
    AudioDiscoveryRules? DiscoveryRules = null)
{
    internal TrackPolicy Validate()
    {
        if (FollowDefaultMicrophone && Selected.Track != Track.LocalMic ||
            AllowSameAppRebind && Selected.Track != Track.RemoteApp)
            throw new ArgumentException("设备重绑不能改变采集范围");
        return this;
    }
}
internal enum CapturePhase { Opening, Active, WaitingForSignal, WaitingForSource, Stopped }
internal interface ICaptureRecoverySink : IAudioSink
{
    ValueTask SourceStopped(CancellationToken ct);
}

internal sealed class CaptureEpochSequence
{
    private int _value;
    internal uint Next() => checked((uint)Interlocked.Increment(ref _value));
}

// Both tracks may run independently against the same meeting clock. The sink is
// called serially per track; Frame.Pcm is valid until the callback returns.
internal sealed class AudioTrackRecovery(
    TimeSpan? poll = null,
    Func<TrackPolicy, CaptureTarget, CancellationToken, CaptureTarget?>? resolve = null,
    Func<Guid, CaptureTarget, long, uint, IAudioSink, CancellationToken, long?, Task>? capture = null,
    Func<long>? clock = null)
{
    private readonly TimeSpan _poll = poll ?? TimeSpan.FromSeconds(1);
    private readonly Func<TrackPolicy, CaptureTarget, CancellationToken, CaptureTarget?> _resolve = resolve ?? Resolve;
    private readonly Func<Guid, CaptureTarget, long, uint, IAudioSink, CancellationToken, long?, Task> _capture =
        capture ?? ((id, target, origin, epoch, sink, ct, earliest) => new AudioPipeline().Run(id, target, origin, epoch, sink, ct, earliest));
    private readonly Func<long> _clock = clock ?? (() => CaptureSource.ClockUs);

    internal Task Run(Guid meetingId, long originUs, TrackPolicy requested, IAudioSink sink,
        Action<CapturePhase, uint> status, CancellationToken ct, CaptureEpochSequence? epochs = null, Func<bool>? persistTailGap = null) =>
        Task.Run(() => Work(meetingId, originUs, requested.Validate(), sink, status, ct, epochs ?? new(), persistTailGap), ct);

    private async Task Work(Guid meetingId, long originUs, TrackPolicy policy, IAudioSink sink,
        Action<CapturePhase, uint> status, CancellationToken ct, CaptureEpochSequence epochs, Func<bool>? persistTailGap)
    {
        var selected = policy.Selected;
        uint epoch = 0;
        long until = Math.Max(originUs, _clock());
        var waiting = false;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                CaptureTarget? candidate;
                try { candidate = _resolve(policy, selected, ct); }
                catch (Exception error) when (IsRecoverable(error)) { candidate = null; }
                if (candidate is null)
                {
                    if (!waiting) status(CapturePhase.WaitingForSource, epoch);
                    waiting = true;
                    await Task.Delay(_poll, ct).ConfigureAwait(false);
                    continue;
                }
                if (!Allowed(policy, candidate)) throw new InvalidOperationException("设备重绑改变了采集范围");
                selected = candidate;
                var currentEpoch = epoch = epochs.Next();
                var resumedUs = Math.Max(until, _clock());
                var previousBoundary = until;
                var sinkForEpoch = new RecoverySink(sink, selected.Track, currentEpoch, originUs, until,
                    resumedUs, waiting, status, _clock);
                status(CapturePhase.Opening, currentEpoch);
                using var source = CancellationTokenSource.CreateLinkedTokenSource(ct);
                Task? run = null;
                try
                {
                    run = _capture(meetingId, candidate, originUs, currentEpoch, sinkForEpoch, source.Token, resumedUs);
                    while (!run.IsCompleted && !ct.IsCancellationRequested)
                    {
                        var timer = Task.Delay(_poll, ct);
                        if (await Task.WhenAny(run, timer).ConfigureAwait(false) == run) break;
                        ct.ThrowIfCancellationRequested();
                        sinkForEpoch.CheckSignal();
                        if (!policy.FollowDefaultMicrophone) continue;
                        CaptureTarget? current;
                        try { current = _resolve(policy, selected, ct); }
                        catch (Exception error) when (IsRecoverable(error)) { current = null; }
                        if (current?.EndpointId != selected.EndpointId)
                        { source.Cancel(); break; }
                    }
                    await run.ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (source.IsCancellationRequested) { }
                catch (Exception error) when (IsRecoverable(error)) { }
                finally
                {
                    source.Cancel();
                    if (run is { IsCompleted: false })
                    {
                        try { await run.ConfigureAwait(false); }
                        catch (OperationCanceledException) when (source.IsCancellationRequested) { }
                        catch (Exception error) when (IsRecoverable(error)) { }
                    }
                }
                until = Math.Max(previousBoundary, sinkForEpoch.EndUs);
                if (sinkForEpoch.Opened) waiting = false;
                if (ct.IsCancellationRequested) break;
                waiting = true;
                status(CapturePhase.WaitingForSource, currentEpoch);
                if (sink is ICaptureRecoverySink recovering)
                    await recovering.SourceStopped(ct).ConfigureAwait(false);
                await Task.Delay(_poll, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        finally
        {
            try
            {
                if (ct.IsCancellationRequested && waiting && persistTailGap?.Invoke() == true && _clock() > until)
                {
                    using var deadline = new CancellationTokenSource(TimeSpan.FromMilliseconds(750));
                    var lost = AudioPipeline.Gap(policy.Selected.Track, originUs, until, _clock(), "source_unavailable");
                    if (lost.EndMs > lost.StartMs)
                    {
                        try { await sink.Gap(lost, deadline.Token).ConfigureAwait(false); }
                        catch (OperationCanceledException) when (deadline.IsCancellationRequested) { }
                    }
                }
            }
            finally { status(CapturePhase.Stopped, epoch); }
        }
    }

    internal static bool Allowed(TrackPolicy policy, CaptureTarget target) =>
        target.Track == policy.Selected.Track && (target.Track switch
        {
            Track.LocalMic => target.EndpointId is not null && (policy.FollowDefaultMicrophone || target.EndpointId == policy.Selected.EndpointId),
            Track.RemoteDevice => target.EndpointId is not null && target.EndpointId == policy.Selected.EndpointId,
            Track.RemoteApp => target.App is { } next && policy.Selected.App is { } original &&
                next.App == original.App && next.Publisher == original.Publisher &&
                string.Equals(next.Path, original.Path, StringComparison.OrdinalIgnoreCase) &&
                (policy.AllowSameAppRebind || (next.Pid == original.Pid && next.StartedUtc == original.StartedUtc)),
            _ => false
        });

    private static CaptureTarget? Resolve(TrackPolicy policy, CaptureTarget last, CancellationToken ct)
    {
        if (last.Track == Track.RemoteApp)
        {
            if (last.App is { } app && (policy.DiscoveryRules is { } rules
                ? AudioTargets.AllowedByRules(app, rules) : AudioTargets.StillSame(app))) return last;
            if (!policy.AllowSameAppRebind) return null;
            return UniqueReplacement(policy, AudioTargets.MeetingApps(ct, policy.DiscoveryRules));
        }
        var inputs = last.Track == Track.LocalMic;
        var devices = AudioTargets.Endpoints(inputs ? Wasapi.Capture : Wasapi.Render);
        var endpoint = policy.FollowDefaultMicrophone
            ? devices.FirstOrDefault(d => d.Communications) ?? devices.FirstOrDefault(d => d.Console)
            : devices.FirstOrDefault(d => d.Id == policy.Selected.EndpointId);
        if (endpoint is null) return null;
        return inputs ? CaptureTarget.Microphone(endpoint) : CaptureTarget.Output(endpoint);
    }

    internal static CaptureTarget? UniqueReplacement(TrackPolicy policy, IEnumerable<MeetingApp> apps)
    {
        if (!policy.AllowSameAppRebind) return null;
        var replacements = apps.Select(CaptureTarget.Process).Where(c => Allowed(policy, c)).Take(2).ToArray();
        return replacements.Length == 1 ? replacements[0] : null;
    }

    internal static bool IsRecoverable(Exception error) => error is CaptureFailure { Code: "TARGET_EXITED" or "ENDPOINT_NOT_ACTIVE" } ||
        error is COMException e && (uint)e.HResult is 0x88890004 or 0x88890010 or 0x88890026 or 0x80070490;

    private sealed class RecoverySink(IAudioSink inner, Track track, uint epoch, long originUs, long start, long resumed,
        bool recovering, Action<CapturePhase, uint> state, Func<long> clock) : IAudioSink
    {
        internal long EndUs { get; private set; } = start;
        internal bool Opened { get; private set; }
        private readonly object _signalGate = new();
        private bool _signal;
        private long? _lastSignalUs;

        public async ValueTask FormatOpened(Track t, SampleFormat format, CancellationToken ct)
        {
            if (recovering && resumed > EndUs)
            {
                await inner.Gap(AudioPipeline.Gap(track, originUs, EndUs, resumed, "source_rebind"), ct).ConfigureAwait(false);
                EndUs = resumed;
            }
            await inner.FormatOpened(t, format, ct).ConfigureAwait(false);
            lock (_signalGate)
            {
                Opened = true;
                state(CapturePhase.WaitingForSignal, epoch);
            }
        }
        internal void CheckSignal() => ReportSignal(false);
        private void ReportSignal(bool audible)
        {
            lock (_signalGate)
            {
                if (!Opened) return;
                var now = clock();
                if (audible) _lastSignalUs = now;
                var hasSignal = _lastSignalUs is { } last && now - last < 2_000_000;
                if (hasSignal == _signal) return;
                _signal = hasSignal;
                state(hasSignal ? CapturePhase.Active : CapturePhase.WaitingForSignal, epoch);
            }
        }
        public async ValueTask Frame(AudioFrame frame, CancellationToken ct)
        {
            if (frame.Track != track || frame.CaptureEpoch != epoch) return;
            var audible = false;
            for (var i = 0; i + 1 < frame.Pcm.Length; i += 2)
                if (Math.Abs((int)BinaryPrimitives.ReadInt16LittleEndian(frame.Pcm.AsSpan(i, 2))) >= 132) { audible = true; break; }
            ReportSignal(audible);
            await inner.Frame(frame, ct).ConfigureAwait(false);
            EndUs = Math.Max(EndUs, originUs + (frame.StartMs + frame.DurationMs) * 1000);
        }
        public async ValueTask Gap(AudioGap gap, CancellationToken ct)
        {
            await inner.Gap(gap, ct).ConfigureAwait(false);
            EndUs = Math.Max(EndUs, originUs + gap.EndMs * 1000);
        }
    }
}
