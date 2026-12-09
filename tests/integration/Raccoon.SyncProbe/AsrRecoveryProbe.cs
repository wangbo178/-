using System.Collections.Concurrent;
using System.Text.Json;
using Raccoon.Desktop;
using Raccoon.Desktop.Audio;

internal static class AsrRecoveryProbe
{
    internal static async Task Run(MeetingApi api, CancellationToken ct)
    {
        var meeting = await api.Create(Guid.NewGuid(), "设备恢复联调", ct);
        var sync = new MeetingSync(api, meeting.MeetingId);
        var seen = new ConcurrentQueue<CloudEvent>();
        using var syncLife = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var syncTask = sync.Run(page => { foreach (var e in page) seen.Enqueue(e); }, _ => { }, syncLife.Token);
        try
        {
            const long origin = 1_000_000;
            long now = origin;
            var target = CaptureTarget.Microphone(new Endpoint("fixture", "Fixture microphone", true, true));
            var count = 0;
            var states = new ConcurrentQueue<CapturePhase>();
            using var recording = CancellationTokenSource.CreateLinkedTokenSource(ct);
            void Enqueue(string kind, object payload)
            {
                Require(sync.TryEnqueue(kind, JsonSerializer.SerializeToElement(payload), out _), "record capture event");
            }
            await using (var track = new AsrTrack(api, meeting.MeetingId, Track.LocalMic,
                (update, _) =>
                {
                    if (update.Final) Enqueue(update.Revision == 1 ? "transcript.final" : "transcript.revision",
                        new { source = "local_mic", segment_id = update.SegmentId, revision = update.Revision, start_ms = update.StartMs,
                            end_ms = update.EndMs, text = update.Text });
                    return ValueTask.CompletedTask;
                },
                (gap, _) =>
                {
                    Enqueue("capture.gap", new { source = "local_mic", start_ms = gap.StartMs, end_ms = gap.EndMs, reason = gap.Reason });
                    return ValueTask.CompletedTask;
                }, () => true))
            {
                var recovery = new AudioTrackRecovery(TimeSpan.FromMilliseconds(12), (_, _, _) =>
                    {
                        switch (++count)
                        {
                            case 1: return target;
                            case 2: Volatile.Write(ref now, origin + 250_000); return null;
                            case 3: Volatile.Write(ref now, origin + 400_000); return target;
                            default: Volatile.Write(ref now, origin + 850_000); recording.Cancel(); return null;
                        }
                    },
                    async (id, _, _, epoch, output, token, earliest) =>
                    {
                        await output.FormatOpened(Track.LocalMic, new SampleFormat(16000, 1, 2, 16, false, 16), token);
                        var baseMs = (earliest!.Value - origin) / 1000;
                        var local = Guid.NewGuid();
                        for (uint index = 0; index < 5; ++index)
                            await output.Frame(new(id, Track.LocalMic, epoch, local, index + 1, baseMs + index * 20, 20,
                                index == 0 ? new byte[640] : Enumerable.Repeat((byte)4, 640).ToArray()), token);
                        throw new CaptureFailure("ENDPOINT_NOT_ACTIVE", "fixture disconnect");
                    }, () => Volatile.Read(ref now));
                await recovery.Run(meeting.MeetingId, origin, new(target, false, false), track,
                    (phase, _) => states.Enqueue(phase), recording.Token, new CaptureEpochSequence(), () => true);
            }
            Require(states.Contains(CapturePhase.WaitingForSignal) && states.Contains(CapturePhase.Active) &&
                states.Contains(CapturePhase.WaitingForSource), "wait for sound, detect sound and wait for device");
            Require(await sync.WaitForDrain(TimeSpan.FromSeconds(8), ct), "save synthetic recording and gaps");
            Require(seen.Count(e => e.Kind == "capture.gap") == 2 && seen.Count(e => e.Kind == "transcript.final") == 2,
                "both gaps and both final transcripts replayed");
            Console.WriteLine("Desktop ASR recovery passed: old relay drained, new relay resumed, both gap types replayed.");
        }
        finally
        {
            syncLife.Cancel();
            try { await syncTask; } catch (OperationCanceledException) when (syncLife.IsCancellationRequested) { }
        }
    }
    private static void Require(bool value, string message)
    {
        if (!value) throw new InvalidOperationException(message);
    }
}
