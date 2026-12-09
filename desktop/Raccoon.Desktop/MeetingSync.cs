using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Text.Json;
using System.Threading.Channels;

namespace Raccoon.Desktop;

internal sealed class MeetingSync(IMeetingTransport api, Guid meetingId)
{
    private const int MaxQueuedBytes = 8 * 1024 * 1024, MaxBatchBytes = 512 * 1024 - 256;
    private const int MaxQueuedEvents = 2000, MaxBatchEvents = 100;
    private readonly Guid _producer = Guid.NewGuid();
    private readonly Queue<(MeetingEvent Event, int Size)> _pending = new();
    private readonly Channel<bool> _wake = Channel.CreateBounded<bool>(new BoundedChannelOptions(1)
    { FullMode = BoundedChannelFullMode.DropWrite, SingleReader = true });
    private readonly object _gate = new();
    private int _queuedBytes;
    private int _running;
    private ulong _allocated;
    private ulong _cursor;
    private ulong _lastAck;
    private MeetingEvent[]? _inFlight;
    public int Pending { get { lock (_gate) return _pending.Count; } }
    public ulong Cursor { get { lock (_gate) return _cursor; } }
    public void ResetReplay()
    {
        if (Volatile.Read(ref _running) != 0) throw new InvalidOperationException("会议同步仍在运行");
        lock (_gate) _cursor = 0;
    }

    public bool TryEnqueue(string kind, JsonElement payload, out Guid eventId)
    {
        eventId = Guid.Empty;
        lock (_gate)
        {
            if (_pending.Count >= MaxQueuedEvents || _allocated == ulong.MaxValue || payload.ValueKind != JsonValueKind.Object) return false;
            var e = new MeetingEvent(Guid.NewGuid(), meetingId, _producer, "1",
                (_allocated + 1).ToString(CultureInfo.InvariantCulture), kind, payload.Clone());
            var size = JsonSerializer.SerializeToUtf8Bytes(e, MeetingApi.Json).Length + 1;
            if (size > MaxBatchBytes || _queuedBytes + size > MaxQueuedBytes) return false;
            _pending.Enqueue((e, size));
            _queuedBytes += size;
            _allocated++;
            eventId = e.EventId;
        }
        _wake.Writer.TryWrite(true);
        return true;
    }

    // Apply a page in order before increasing its read cursor. An append receipt does
    // not advance this cursor; remote events can precede or interleave our own writes.
    public async Task Run(Action<IReadOnlyList<CloudEvent>> apply, Action<string> status, CancellationToken ct, Action<EventPage>? state = null)
    {
        if (Interlocked.Exchange(ref _running, 1) != 0) throw new InvalidOperationException("会议同步已运行");
        var failures = 0;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    var cursor = Cursor;
                    var page = await api.Pull(meetingId, cursor, ct);
                    ct.ThrowIfCancellationRequested();
                    var watermark = ParseSequence(page.LastEventSeq);
                    if (watermark < cursor || page.Events is null || page.Events.Length > 32)
                        throw new InvalidDataException("无效的云确认点");
                    foreach (var e in page.Events)
                    {
                        if (e is null || e.EventId == Guid.Empty || cursor == ulong.MaxValue ||
                            ParseSequence(e.EventSeq) != ++cursor || cursor > watermark)
                            throw new InvalidDataException("云事件序号有缺口");
                    }
                    if (page.Events.Length == 0 && cursor != watermark) throw new InvalidDataException("云事件序号有缺口");
                    if (page.Events.Length > 0) apply(page.Events);
                    lock (_gate) _cursor = cursor;
                    state?.Invoke(page);

                    var batch = _inFlight ??= NextBatch();
                    var wrote = batch.Length > 0;
                    if (wrote)
                    {
                        var acks = await api.Append(meetingId, batch, ct);
                        ct.ThrowIfCancellationRequested();
                        Accept(batch, acks);
                    }
                    _inFlight = null;
                    failures = 0;
                    status($"云端已确认至 #{cursor} · 待保存 {Pending} 条");
                    if (wrote || cursor < watermark) continue;
                    await WaitForPoll(ct);
                }
                catch (Exception e) when (e is HttpRequestException or TimeoutException || e is CloudError { Retryable: true })
                {
                    // Keep an in-flight batch unchanged until its exact receipts arrive.
                    status($"云连接中断，正在重连 · 待保存 {Pending} 条");
                    var seconds = 1 << Math.Min(failures++, 4);
                    await Task.Delay(TimeSpan.FromSeconds(seconds), ct);
                }
            }
        }
        finally { Volatile.Write(ref _running, 0); }
    }

    public async Task<bool> WaitForDrain(TimeSpan timeout, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(timeout);
        _wake.Writer.TryWrite(true);
        try
        {
            while (!IsDrained()) await Task.Delay(100, deadline.Token);
            return true;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return false; }
    }
    private bool IsDrained() { lock (_gate) return _pending.Count == 0 && _cursor >= _lastAck; }

    private MeetingEvent[] NextBatch()
    {
        lock (_gate)
        {
            List<MeetingEvent> batch = [];
            var total = 0;
            foreach (var (e, size) in _pending)
            {
                if (batch.Count >= MaxBatchEvents || total + size > MaxBatchBytes) break;
                total += size;
                batch.Add(e);
            }
            return batch.ToArray();
        }
    }

    private void Accept(MeetingEvent[] batch, EventAck[] acks)
    {
        lock (_gate)
        {
            if (acks is null || acks.Length != batch.Length) throw new InvalidDataException("云回执数量不匹配");
            var ackCursor = _lastAck;
            for (int i = 0; i < batch.Length; i++)
            {
                if (acks[i] is null || acks[i].EventId != batch[i].EventId)
                    throw new InvalidDataException("云回执与所提交事件不匹配");
                var seq = ParseSequence(acks[i].EventSeq);
                if (seq <= ackCursor) throw new InvalidDataException("云回执序号重复或倒退");
                ackCursor = seq;
            }
            for (int i = 0; i < batch.Length; i++) _queuedBytes -= _pending.Dequeue().Size;
            _lastAck = ackCursor;
        }
    }

    private async Task WaitForPoll(CancellationToken ct)
    {
        using var poll = CancellationTokenSource.CreateLinkedTokenSource(ct);
        poll.CancelAfter(TimeSpan.FromSeconds(3));
        try
        {
            if (await _wake.Reader.WaitToReadAsync(poll.Token))
            {
                while (_wake.Reader.TryRead(out _)) { }
                await Task.Delay(TimeSpan.FromMilliseconds(250), ct);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { }
    }

    private static ulong ParseSequence(string value) =>
        ulong.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var n) &&
        value == n.ToString(CultureInfo.InvariantCulture) ? n : throw new InvalidDataException("云事件序号无效");
}
