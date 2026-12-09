using System.Net.WebSockets;

namespace Raccoon.Desktop.Audio;

internal sealed class AsrTrack(MeetingApi api, Guid meetingId, Track track,
    Func<TranscriptUpdate, CancellationToken, ValueTask> transcript, Func<AudioGap, CancellationToken, ValueTask> gap,
    Func<bool> allowTail, Func<TimeSpan>? tailTime = null) : ICaptureRecoverySink, IAsyncDisposable
{
    private const int StreamLimitMs = 120_000;
    private readonly byte[] _batch = new byte[3200];
    private AsrSocket? _socket;
    private uint _epoch;
    private long _start, _streamStart, _lastCaptureEnd, _confirmedThrough;
    private int _size, _sentMs, _retries;
    private long _firstSendUs;
    private string TrackId => track switch { Track.LocalMic => "local_mic", Track.RemoteApp => "remote_app", _ => "remote_device" };

    public async ValueTask FormatOpened(Track t, SampleFormat format, CancellationToken ct)
    {
        if (_socket is not null) await Drain(ct).ConfigureAwait(false);
    }

    public async ValueTask SourceStopped(CancellationToken ct)
    {
        if (allowTail()) await Drain(ct, tailTime?.Invoke()).ConfigureAwait(false);
        else await CloseSocket().ConfigureAwait(false);
        Array.Clear(_batch);
        _size = 0;
    }
    public async ValueTask Frame(AudioFrame frame, CancellationToken ct)
    {
        if (frame.Track != track || frame.MeetingId != meetingId || frame.Pcm.Length != 640) throw new InvalidOperationException("音轨帧绑定错误");
        if (_socket is not null && (_epoch != frame.CaptureEpoch || Math.Abs(frame.StartMs - _lastCaptureEnd) > 2 ||
            _sentMs + (_size + frame.Pcm.Length) / 32 > StreamLimitMs))
        {
            await Drain(ct).ConfigureAwait(false);
            if (frame.StartMs > _lastCaptureEnd + 2)
                await gap(new(track, _lastCaptureEnd, frame.StartMs, "clock_gap"), ct).ConfigureAwait(false);
        }
        if (_socket is null) await Connect(frame, ct).ConfigureAwait(false);
        if (_size == 0) _start = frame.StartMs;
        frame.Pcm.CopyTo(_batch, _size);
        _size += frame.Pcm.Length;
        _lastCaptureEnd = frame.StartMs + frame.DurationMs;
        if (_size < _batch.Length) return;
        await Flush(ct).ConfigureAwait(false);
    }

    public async ValueTask Gap(AudioGap lost, CancellationToken ct)
    {
        if (lost.Track != track) throw new InvalidOperationException("音轨间断绑定错误");
        if (_socket is not null) await Drain(ct).ConfigureAwait(false);
        _lastCaptureEnd = Math.Max(_lastCaptureEnd, lost.EndMs);
        await gap(lost, ct).ConfigureAwait(false);
    }
    private async Task Connect(AudioFrame frame, CancellationToken ct)
    {
        while (true)
        {
            var opened = new AsrSocket();
            var connected = false;
            try
            {
                _streamStart = frame.StartMs;
                Volatile.Write(ref _confirmedThrough, _streamStart);
                await opened.Open(api, meetingId, TrackId, frame.CaptureEpoch, async (update, token) =>
                {
                    await transcript(update, token).ConfigureAwait(false);
                    if (update.Final && update.EndMs > Volatile.Read(ref _confirmedThrough))
                        Volatile.Write(ref _confirmedThrough, update.EndMs);
                }, ct).ConfigureAwait(false);
                _socket = opened; connected = true; _epoch = frame.CaptureEpoch; _sentMs = 0; _firstSendUs = 0;
                return;
            }
            catch (Exception ex) when (Transient(ex)) { }
            finally { if (!connected) await opened.DisposeAsync().ConfigureAwait(false); }
            await RetryDelay(ct).ConfigureAwait(false);
        }
    }
    private async Task Flush(CancellationToken ct)
    {
        if (_size == 0 || _socket is null) return;
        try
        {
            var now = CaptureSource.ClockUs;
            if (_firstSendUs == 0) _firstSendUs = now;
            var waitUs = _firstSendUs + _sentMs * 1000L - now - 500_000;
            if (waitUs > 0) await Task.Delay(TimeSpan.FromMicroseconds(waitUs), ct).ConfigureAwait(false);
            await _socket.Send(_start, _batch.AsMemory(0, _size), ct).ConfigureAwait(false);
            _sentMs += _size / 32;
            if (_sentMs >= 3000) _retries = 0;
        }
        catch (Exception ex) when (Transient(ex))
        {
            await FailSpan(ct).ConfigureAwait(false);
            await RetryDelay(ct).ConfigureAwait(false);
        }
        finally { Array.Clear(_batch); _size = 0; }
    }
    private async Task Drain(CancellationToken ct, TimeSpan? timeout = null)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var wait = timeout ?? TimeSpan.FromSeconds(6);
        if (wait <= TimeSpan.Zero) stop.Cancel(); else stop.CancelAfter(wait);
        try
        {
            stop.Token.ThrowIfCancellationRequested();
            await Flush(stop.Token).ConfigureAwait(false);
            if (_socket is not null) await _socket.Finish(stop.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (Transient(ex) || ex is OperationCanceledException && !ct.IsCancellationRequested)
        {
            await FailSpan(ct).ConfigureAwait(false);
        }
        finally { await CloseSocket().ConfigureAwait(false); }
    }
    private async Task FailSpan(CancellationToken ct)
    {
        await CloseSocket().ConfigureAwait(false);
        var boundary = Math.Max(_streamStart, Volatile.Read(ref _confirmedThrough));
        if (_lastCaptureEnd > boundary)
            await gap(new(track, boundary, _lastCaptureEnd, "relay_disconnected"), ct).ConfigureAwait(false);
    }
    private Task RetryDelay(CancellationToken ct)
    {
        if (_retries >= 3) throw new AsrRemoteFailure("ASR_RECONNECT_EXHAUSTED");
        return Task.Delay(TimeSpan.FromSeconds(1 << _retries++), ct);
    }
    private static bool Transient(Exception ex) => ex is WebSocketException or TimeoutException or System.Net.Http.HttpRequestException ||
        ex is AsrRemoteFailure { Retryable: true };
    private async ValueTask CloseSocket()
    {
        var socket = _socket;
        _socket = null;
        if (socket is not null) await socket.DisposeAsync().ConfigureAwait(false);
    }
    public async ValueTask DisposeAsync()
    {
        try { if (allowTail()) await Drain(CancellationToken.None, tailTime?.Invoke()).ConfigureAwait(false); }
        finally { await CloseSocket().ConfigureAwait(false); Array.Clear(_batch); _size = 0; }
    }
}
