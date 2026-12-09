using System.Buffers.Binary;
using System.IO;
using System.Net.WebSockets;
using System.Text.Json;

namespace Raccoon.Desktop.Audio;

internal sealed record TranscriptUpdate(string TrackId, Guid StreamId, Guid SegmentId, string ProviderUtteranceId,
    int UpdateSeq, int Revision, bool Final, long StartMs, long EndMs, string Text);
internal sealed class AsrRemoteFailure(string code) : Exception(code)
{
    internal bool Retryable => Message is "ASR_UPSTREAM_UNAVAILABLE" or "ASR_UPSTREAM_TIMEOUT" or "ASR_TRACK_BUSY" or
        "ASR_FINISH_TIMEOUT" or "ASR_IDLE" or "ASR_PROFILE_CHANGED" or "UNAUTHENTICATED";
}

internal sealed class AsrSocket : IAsyncDisposable
{
    private readonly ClientWebSocket _socket = new();
    private readonly CancellationTokenSource _lifetime = new();
    private readonly TaskCompletionSource _ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource _finished = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private Task? _reader;
    private uint _sequence;
    private int _update;
    private bool _accepted;
    internal Guid StreamId { get; } = Guid.NewGuid();

    internal async Task Open(MeetingApi api, Guid meetingId, string trackId, uint epoch,
        Func<TranscriptUpdate, CancellationToken, ValueTask> transcript, CancellationToken ct)
    {
        using var startup = CancellationTokenSource.CreateLinkedTokenSource(ct, _lifetime.Token);
        startup.CancelAfter(TimeSpan.FromSeconds(15));
        var ticket = await api.RequestTranscription(meetingId, trackId, StreamId, epoch, startup.Token).ConfigureAwait(false);
        var endpoint = api.TranscriptionSocket(ticket);
        if (endpoint.IsLoopback) _socket.Options.Proxy = null;
        _socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(10);
        _socket.Options.SetRequestHeader("Authorization", "Bearer " + ticket.Ticket);
        try
        {
            await _socket.ConnectAsync(endpoint, startup.Token).ConfigureAwait(false);
            _reader = Read(trackId, transcript);
            await Json(new { type = "open", trackId, streamId = StreamId, captureEpoch = epoch,
                format = new { sampleRate = 16000, channels = 1, encoding = "pcm16le" } }, startup.Token).ConfigureAwait(false);
            await _ready.Task.WaitAsync(startup.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException e) when (!ct.IsCancellationRequested) { throw new TimeoutException("转写连接超时", e); }
    }
    internal async Task Send(long startMs, ReadOnlyMemory<byte> pcm, CancellationToken ct)
    {
        if (_finished.Task.IsFaulted) await _finished.Task.ConfigureAwait(false);
        if (startMs < 0 || pcm.Length is < 640 or > 3200 || pcm.Length % 640 != 0) throw new InvalidDataException("音频帧无效");
        byte[] frame = new byte[14 + pcm.Length];
        BinaryPrimitives.WriteUInt32LittleEndian(frame, checked(++_sequence));
        BinaryPrimitives.WriteUInt64LittleEndian(frame.AsSpan(4), (ulong)startMs);
        BinaryPrimitives.WriteUInt16LittleEndian(frame.AsSpan(12), (ushort)(pcm.Length / 32));
        pcm.CopyTo(frame.AsMemory(14));
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct, _lifetime.Token);
        deadline.CancelAfter(TimeSpan.FromSeconds(4));
        try { await _socket.SendAsync(frame.AsMemory(), WebSocketMessageType.Binary, true, deadline.Token).ConfigureAwait(false); }
        catch (OperationCanceledException e) when (!ct.IsCancellationRequested) { throw new TimeoutException("传送音频超时", e); }
        finally { Array.Clear(frame); }
    }
    internal async Task Finish(CancellationToken ct)
    {
        if (!_accepted) return;
        if (_finished.Task.IsFaulted) await _finished.Task.ConfigureAwait(false);
        await Json(new { type = "finish", lastSeq = _sequence }, ct).ConfigureAwait(false);
        await _finished.Task.WaitAsync(ct).ConfigureAwait(false);
    }
    private async Task Read(string trackId, Func<TranscriptUpdate, CancellationToken, ValueTask> transcript)
    {
        using var bytes = new MemoryStream();
        var chunk = new byte[4096];
        try
        {
            while (!_lifetime.IsCancellationRequested)
            {
                var part = await _socket.ReceiveAsync(chunk.AsMemory(), _lifetime.Token).ConfigureAwait(false);
                if (part.MessageType == WebSocketMessageType.Close) break;
                if (part.MessageType != WebSocketMessageType.Text || bytes.Length + part.Count > 256 * 1024)
                    throw new InvalidDataException("转写响应无效");
                bytes.Write(chunk, 0, part.Count);
                if (!part.EndOfMessage) continue;
                using var doc = JsonDocument.Parse(bytes.GetBuffer().AsMemory(0, (int)bytes.Length));
                var value = doc.RootElement;
                switch (value.GetProperty("type").GetString())
                {
                    case "ready" when !_accepted && value.GetProperty("streamId").GetGuid() == StreamId:
                        _accepted = true; _ready.TrySetResult(); break;
                    case "transcript" when _accepted:
                        var update = value.GetProperty("update").Deserialize<TranscriptUpdate>(MeetingApi.Json);
                        if (update is null || update.TrackId != trackId || update.StreamId != StreamId || update.SegmentId == Guid.Empty ||
                            update.UpdateSeq != _update + 1 || update.StartMs < 0 || update.EndMs < update.StartMs ||
                            update.EndMs > 86_520_000 || update.Final && update.Revision < 1 ||
                            string.IsNullOrWhiteSpace(update.Text) || update.Text.Length > 32000) throw new InvalidDataException("转写响应不匹配");
                        _update = update.UpdateSeq;
                        await transcript(update, _lifetime.Token).ConfigureAwait(false);
                        break;
                    case "finished" when _accepted:
                        _finished.TrySetResult(); return;
                    case "error":
                        throw new AsrRemoteFailure(value.GetProperty("code").GetString() ?? "ASR_FAILED");
                    default: throw new InvalidDataException("未知转写响应");
                }
                bytes.SetLength(0);
            }
            throw new AsrRemoteFailure("ASR_UPSTREAM_UNAVAILABLE");
        }
        catch (Exception e)
        {
            _ready.TrySetException(e);
            _finished.TrySetException(e);
        }
    }
    private Task Json<T>(T value, CancellationToken ct) =>
        _socket.SendAsync(JsonSerializer.SerializeToUtf8Bytes(value, MeetingApi.Json).AsMemory(), WebSocketMessageType.Text, true, ct).AsTask();
    public async ValueTask DisposeAsync()
    {
        _lifetime.Cancel();
        _socket.Abort();
        if (_reader is not null) await _reader.ConfigureAwait(false);
        if (_ready.Task.IsFaulted) _ = _ready.Task.Exception;
        if (_finished.Task.IsFaulted) _ = _finished.Task.Exception;
        _socket.Dispose();
        _lifetime.Dispose();
    }
}
