using System.Buffers.Binary;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Channels;

namespace Raccoon.Desktop.Audio;

internal sealed record AudioFrame(Guid MeetingId, Track Track, uint CaptureEpoch, Guid StreamId, uint Seq,
    long StartMs, ushort DurationMs, byte[] Pcm)
{
    internal const int SampleRate = 16000, Channels = 1, SamplesPerFrame = 320;
    internal const string Format = "pcm16le";
}
internal sealed record AudioGap(Track Track, long StartMs, long EndMs, string Reason);
internal interface IAudioSink
{
    ValueTask FormatOpened(Track track, SampleFormat format, CancellationToken ct);
    ValueTask Frame(AudioFrame frame, CancellationToken ct);
    ValueTask Gap(AudioGap gap, CancellationToken ct);
}

internal sealed class AudioPipeline
{
    private const int OverflowUs = 2_000_000;
    private readonly Queue<RawAudio> _packets = new();
    private readonly Channel<bool> _signal = Channel.CreateBounded<bool>(new BoundedChannelOptions(1)
    { SingleReader = true, FullMode = BoundedChannelFullMode.DropWrite });
    private readonly object _gate = new();
    private long _frames, _bytes, _overflowStart;
    private SampleFormat _format;
    private (long StartUs,long EndUs)? _dropped;
    private bool _started, _done, _overload;

    internal async Task Run(Guid meetingId, CaptureTarget target, long originUs, uint captureEpoch, IAudioSink sink, CancellationToken ct,
        long? earliestUs = null)
    {
        if (target.App is null && string.IsNullOrWhiteSpace(target.EndpointId)) throw new ArgumentException("未选择音频来源");
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(ct);
        async Task ReadNative()
        {
            try
            {
                await CaptureSource.Capture(target, format =>
                { lock (_gate) { _started = true; _format = format; } _signal.Writer.TryWrite(true); }, Push, lifetime.Token).ConfigureAwait(false);
            }
            finally
            {
                lock (_gate) _done = true;
                _signal.Writer.TryWrite(true);
            }
        }
        var capture = ReadNative();
        var streamId = Guid.NewGuid();
        uint sequence = 0;
        PcmFramer? framer = null;
        RawAudio? previous = null;
        var emittedUntilUs = Math.Max(originUs, earliestUs ?? originUs);
        try
        {
            while (!lifetime.IsCancellationRequested)
            {
                if (!await _signal.Reader.WaitToReadAsync(lifetime.Token).ConfigureAwait(false)) break;
                while (_signal.Reader.TryRead(out _)) { }
                while (!lifetime.IsCancellationRequested)
                {
                    RawAudio? packet = null;
                    (long StartUs,long EndUs)? dropped;
                    bool started, done, overload;
                    lock (_gate)
                    {
                        started = _started; done = _done; dropped = _dropped; _dropped = null; overload = _overload;
                        if (_packets.TryDequeue(out packet))
                        { _frames -= packet.Frames; _bytes -= packet.Bytes?.Length ?? 0; }
                    }
                    try
                    {
                        if (started && framer is null)
                        {
                            framer = new PcmFramer(_format);
                            await sink.FormatOpened(target.Track, _format, lifetime.Token).ConfigureAwait(false);
                        }
                        if (dropped is { } lost)
                        {
                            await sink.Gap(Gap(target.Track, originUs, emittedUntilUs, Math.Max(lost.EndUs, emittedUntilUs + 1000), "buffer_overflow"),
                                lifetime.Token).ConfigureAwait(false);
                            emittedUntilUs = Math.Max(emittedUntilUs, lost.EndUs);
                            previous = null;
                            framer?.Clear();
                        }
                        if (overload) throw new CaptureFailure("BUFFER_OVERFLOW", "持续无法处理音频，已停止此轨");
                        if (packet is null)
                        {
                            if (done) { await capture.ConfigureAwait(false); return; }
                            break;
                        }
                        var actual = packet.TimeUs;
                        if (previous is not null)
                        {
                            var expected = previous.TimeUs + LengthUs(previous.Frames);
                            var deviceGap = (previous.DevicePosition != 0 && packet.DevicePosition != 0) &&
                                (previous.Flags & Wasapi.TimestampError) == 0 && (packet.Flags & Wasapi.TimestampError) == 0 &&
                                packet.DevicePosition != previous.DevicePosition + (uint)previous.Frames;
                            if ((packet.Flags & Wasapi.Discontinuity) != 0 || deviceGap || Math.Abs(actual - expected) > 30_000)
                            {
                                var boundary = Math.Max(Math.Max(expected, emittedUntilUs), actual);
                                var gapEnd = Math.Max(boundary, emittedUntilUs + 1000);
                                await sink.Gap(Gap(target.Track, originUs, emittedUntilUs, gapEnd, "clock_gap"), lifetime.Token).ConfigureAwait(false);
                                emittedUntilUs = gapEnd;
                                framer!.Clear();
                                actual = gapEnd;
                            }
                            else actual = Math.Max(expected, emittedUntilUs);
                        }
                        else actual = Math.Max(actual, emittedUntilUs);

                        var samples = framer!.Process(packet, actual);
                        try
                        {
                            foreach (var sample in samples)
                            {
                                var frame = new AudioFrame(meetingId, target.Track, captureEpoch, streamId, checked(++sequence),
                                    Math.Max(0, (sample.TimeUs - originUs) / 1000), 20, sample.Bytes);
                                await sink.Frame(frame, lifetime.Token).ConfigureAwait(false);
                                emittedUntilUs = sample.TimeUs + 20_000;
                            }
                        }
                        finally { foreach (var sample in samples) Array.Clear(sample.Bytes); }
                        previous = packet with { TimeUs = actual, Bytes = null };
                    }
                    finally { packet?.Return(); }
                }
            }
        }
        catch (Exception error) when (!ct.IsCancellationRequested && error is COMException or CaptureFailure)
        {
            if (_started && error is not CaptureFailure { Code: "BUFFER_OVERFLOW" } && !AudioTrackRecovery.IsRecoverable(error))
                await sink.Gap(Gap(target.Track, originUs, emittedUntilUs, CaptureSource.ClockUs, "capture_interrupted"), ct).ConfigureAwait(false);
            throw;
        }
        finally
        {
            lifetime.Cancel();
            try { await capture.ConfigureAwait(false); }
            catch when (capture.IsFaulted) { /* The reader already reports the terminal failure. */ }
            lock (_gate)
                while (_packets.TryDequeue(out var packet)) packet.Return();
            framer?.Clear();
        }
    }

    private void Push(RawAudio packet)
    {
        lock (_gate)
        {
            _packets.Enqueue(packet);
            _frames += packet.Frames;
            _bytes += packet.Bytes?.Length ?? 0;
            while (_frames > _format.Rate * 5 || _bytes > CaptureSource.MaxRawBytes)
            {
                var old = _packets.Dequeue();
                _frames -= old.Frames;
                _bytes -= old.Bytes?.Length ?? 0;
                var start = old.TimeUs;
                var end = start + LengthUs(old.Frames);
                _dropped = _dropped is { } aggregate ? (Math.Min(start, aggregate.StartUs), Math.Max(end, aggregate.EndUs)) : (start,end);
                var now = CaptureSource.ClockUs;
                if (_overflowStart == 0 || now - _lastDrop > 500_000) _overflowStart = now;
                _lastDrop = now;
                if (now - _overflowStart >= OverflowUs) _overload = true;
                old.Return();
            }
        }
        _signal.Writer.TryWrite(true);
        if (_overload) throw new CaptureFailure("BUFFER_OVERFLOW", "持续无法处理音频，已停止此轨");
    }
    private long _lastDrop;

    private long LengthUs(int frames) => (long)frames * 1_000_000 / _format.Rate;
    internal static AudioGap Gap(Track track, long originUs, long startUs, long endUs, string reason)
    {
        var start = Math.Max(0, (startUs - originUs) / 1000);
        return new(track, start, Math.Max(start, (endUs - originUs + 999) / 1000), reason);
    }
}

// We sum the time overlap between each source sample and the destination bin.
// Phase is integral and carries between packets, so 44.1 kHz never drifts.
internal sealed class PcmFramer(SampleFormat format)
{
    internal sealed record Sample(long TimeUs, byte[] Bytes);
    private readonly byte[] _frame = new byte[AudioFrame.SamplesPerFrame * 2];
    private int _used, _phase;
    private float _sum;
    private long? _anchor;
    private long _generated;
    internal void Clear()
    {
        _used = 0; _phase = 0; _sum = 0; _anchor = null; _generated = 0;
        Array.Clear(_frame);
    }
    internal List<Sample> Process(RawAudio packet, long timeUs)
    {
        _anchor ??= timeUs;
        List<Sample> result = [];
        for (var i = 0; i < packet.Frames; i++)
        {
            var value = packet.Bytes is null ? 0 : Mix(packet.Bytes.AsSpan(i * format.Stride, format.Stride));
            int remainder = AudioFrame.SampleRate;
            while (remainder != 0)
            {
                var step = Math.Min(remainder, format.Rate - _phase);
                _sum += value * step;
                _phase += step;
                remainder -= step;
                if (_phase != format.Rate) continue;
                var averaged = Math.Clamp(_sum / format.Rate, -1, 1);
                var sample = (short)Math.Clamp((int)MathF.Round(averaged * 32768), short.MinValue, short.MaxValue);
                BinaryPrimitives.WriteInt16LittleEndian(_frame.AsSpan(_used * 2), sample);
                _phase = 0; _sum = 0; _used++; _generated++;
                if (_used == AudioFrame.SamplesPerFrame)
                {
                    result.Add(new(_anchor.Value + (_generated - _used) * 1_000_000 / AudioFrame.SampleRate, (byte[])_frame.Clone()));
                    _used = 0;
                }
            }
        }
        return result;
    }
    private float Mix(ReadOnlySpan<byte> source)
    {
        var width = format.Bits / 8;
        double sum = 0;
        for (int i = 0; i < format.Channels; i++)
        {
            var bytes = source.Slice(i * width, width);
            float value = format.Float ? BitConverter.Int32BitsToSingle(BinaryPrimitives.ReadInt32LittleEndian(bytes)) : format.Bits switch
            {
                8 => (bytes[0] - 128) / 128f,
                16 => BinaryPrimitives.ReadInt16LittleEndian(bytes) / 32768f,
                24 => ((bytes[0] << 8 | bytes[1] << 16 | bytes[2] << 24) >> 8) / 8388608f,
                32 => BinaryPrimitives.ReadInt32LittleEndian(bytes) / 2147483648f,
                _ => throw new InvalidDataException("音频采样格式无效")
            };
            if (float.IsFinite(value)) sum += value;
        }
        return (float)Math.Clamp(sum / format.Channels, -1, 1);
    }
}
