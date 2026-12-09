using System.Buffers.Binary;
using System.Diagnostics;
using System.IO;
using System.Media;
using System.Runtime.InteropServices;
using Raccoon.Desktop.Audio;

if (args.Contains("--quiet-child"))
{
    await Console.In.ReadLineAsync();
    return;
}

// The deterministic part uses no audio hardware.
foreach (var rate in new[] { 16000, 44100, 48000 })
{
    var format = new SampleFormat(rate, 2, 4, 16, false, 16);
    var framer = new PcmFramer(format);
    int remaining = rate, total = 0;
    while (remaining > 0)
    {
        int size = Math.Min(remaining, 127);
        remaining -= size;
        var bytes = new byte[size * 4];
        for (int i = 0; i < size; ++i)
        {
            BinaryPrimitives.WriteInt16LittleEndian(bytes.AsSpan(i * 4), 8192);
            BinaryPrimitives.WriteInt16LittleEndian(bytes.AsSpan(i * 4 + 2), 16384);
        }
        foreach (var frame in framer.Process(new RawAudio(bytes, size, 0, 0, 0), 10_000))
        {
            Require(frame.TimeUs == 10_000 + total * 20_000, "clock drift");
            Require(frame.Bytes.Length == 640, "incorrect rate or frame size");
            for (int i = 0; i < 640; i += 2)
                Require(BinaryPrimitives.ReadInt16LittleEndian(frame.Bytes.AsSpan(i, 2)) == 12288, "incorrect channel average");
            total++;
        }
    }
    Require(total == 50, "expected one second of audio");
}
Console.WriteLine("PCM probe passed: 16/44.1/48 kHz, mono mix, 640-byte frames, continuous timing.");

using (var rebind = new CancellationTokenSource(TimeSpan.FromSeconds(2)))
{
    var a = new Endpoint("original", "Test Mic", true, true);
    var b = new Endpoint("replacement", "Other Mic", true, true);
    var selected = CaptureTarget.Microphone(a);
    var replacement = CaptureTarget.Microphone(b);
    var policy = new TrackPolicy(selected, false, false);
    Require(!AudioTrackRecovery.Allowed(policy, replacement), "locked input cannot switch endpoint");
    Require(AudioTrackRecovery.Allowed(policy with { FollowDefaultMicrophone = true }, replacement), "opt-in input can follow default");
    Require(!AudioTrackRecovery.Allowed(policy with { FollowDefaultMicrophone = true }, CaptureTarget.Output(b)), "rebind cannot switch to device mix");
    var originalApp = new MeetingApp("Fixture", 101, DateTime.UnixEpoch, @"C:\fixture\client.exe", 0, "Publisher A");
    var replacementApp = originalApp with { Pid = 102, StartedUtc = DateTime.UnixEpoch.AddSeconds(1) };
    var remote = new TrackPolicy(CaptureTarget.Process(originalApp), false, true);
    Require(AudioTrackRecovery.UniqueReplacement(remote, [replacementApp])?.App == replacementApp, "one verified replacement");
    Require(AudioTrackRecovery.UniqueReplacement(remote, [replacementApp, replacementApp with { Pid = 103 }]) is null, "ambiguous replacement must wait");
    Require(AudioTrackRecovery.UniqueReplacement(remote, [replacementApp with { Path = @"C:\fixture\other.exe" },
        replacementApp with { Publisher = "Publisher B" }]) is null, "unrelated application cannot replace the source");
    Require(AudioTrackRecovery.UniqueReplacement(remote with { AllowSameAppRebind = false }, [replacementApp]) is null, "locked process cannot restart itself");
    var origin = CaptureSource.ClockUs;
    var sink = new RecoveryProbeSink();
    var trace = new List<(CapturePhase,uint)>();
    var lookups = 0;
    await new AudioTrackRecovery(TimeSpan.FromMilliseconds(30), (_, _, _) => ++lookups == 2 ? null : selected,
        async (_, _, _, epoch, output, ct, earliest) =>
        {
            await output.FormatOpened(Track.LocalMic, new SampleFormat(16000, 1, 2, 16, false, 16), ct);
            long position = Math.Max(0, (earliest!.Value - origin) / 1000);
            await output.Frame(new(Guid.Empty, Track.LocalMic, epoch, Guid.NewGuid(), 1, position, 20, new byte[640]), ct);
            if (epoch == 1) throw new CaptureFailure("ENDPOINT_NOT_ACTIVE", "fixture disconnect");
            rebind.Cancel();
        }).Run(Guid.Empty, origin, policy, sink, (phase, epoch) => trace.Add((phase,epoch)), rebind.Token);
    Require(sink.Epochs.SequenceEqual(new uint[] { 1, 2 }), "rebind must increase capture epoch");
    Require(trace.Contains((CapturePhase.WaitingForSource, 1)), "report disconnected source");
    Require(sink.Gaps.Count == 1 && sink.Gaps[0].Reason == "source_rebind" && sink.Gaps[0].EndMs >= sink.Gaps[0].StartMs,
        "report missing interval after rebind");
    Console.WriteLine("Recovery probe passed: locked source, opt-in default, increasing epoch and gap.");
}

using (var changed = new CancellationTokenSource(TimeSpan.FromSeconds(2)))
{
    var first = CaptureTarget.Microphone(new Endpoint("a", "Default A", true, true));
    var second = CaptureTarget.Microphone(new Endpoint("b", "Default B", true, true));
    var trace = new List<string>();
    var current = first;
    var epochSequence = new CaptureEpochSequence();
    Require(epochSequence.Next() == 1, "first recording");
    var sink = new RecoveryProbeSink();
    await new AudioTrackRecovery(TimeSpan.FromMilliseconds(8), (_, _, _) => current,
        async (id, device, _, epoch, output, ct, _) =>
        {
            trace.Add($"{device.EndpointId}:{epoch}");
            await output.FormatOpened(device.Track, new SampleFormat(16000, 1, 2, 16, false, 16), ct);
            if (device == first)
            {
                current = second;
                try { await Task.Delay(Timeout.Infinite, ct); }
                finally { trace.Add("old capture ended"); }
            }
            else changed.Cancel();
        }).Run(Guid.Empty, CaptureSource.ClockUs, new(first, true, false), sink, (_, _) => {}, changed.Token, epochSequence);
    Require(trace.SequenceEqual(["a:2", "old capture ended", "b:3"]), "default follows only after the old capture stops and epochs survive restart");
    Require(sink.Stopped == 1, "source discontinuity drains relay exactly once");
    Console.WriteLine("Default microphone probe passed: voluntary switch ends the old capture before reopening the new one.");
}

using (var revoked = new CancellationTokenSource(TimeSpan.FromSeconds(2)))
{
    const long origin = 1_000_000;
    var now = origin;
    var target = CaptureTarget.Microphone(new Endpoint("fixture", "Fixture", false, false));
    var sink = new RecoveryProbeSink();
    await new AudioTrackRecovery(TimeSpan.FromMilliseconds(5), (_, _, _) =>
    {
        now = origin + 350_000;
        revoked.Cancel();
        return null;
    }, (_, _, _, _, _, _, _) => throw new InvalidOperationException("Missing source cannot be captured"), () => now)
        .Run(Guid.Empty, origin, new(target, false, false), sink, (_, _) => {}, revoked.Token, persistTailGap: () => false);
    Require(sink.Gaps.Count == 0, "withdrawing consent must not publish a tail gap");
}

if (!args.Contains("--process-loopback") && !args.Contains("--enumerate")) return;
using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
var microphones = await Task.Run(() => AudioTargets.Endpoints(Wasapi.Capture), timeout.Token);
var speakers = await Task.Run(() => AudioTargets.Endpoints(Wasapi.Render), timeout.Token);
var apps = await Task.Run(() => AudioTargets.MeetingApps(timeout.Token));
Console.WriteLine($"Active endpoints: {microphones.Length} capture, {speakers.Length} render. Verified meeting process trees: {string.Join(", ", apps.Select(a => a.Display))}.");
var disabled = AudioDiscoveryRules.FromCloud(new(1, Guid.NewGuid(), new()));
Require(AudioTargets.MeetingApps(timeout.Token, disabled).Length == 0, "disabled discovery cannot fall through to built-in process rules");
Require(apps.All(app => AudioTargets.AllowedByRules(app, AudioDiscoveryRules.BuiltIn)), "discovered roots pass scope and signature revalidation");
if (!args.Contains("--process-loopback")) return;
if (speakers.Length == 0) throw new InvalidOperationException("Requires one active render endpoint.");
if (!CaptureSource.SupportsProcessLoopback) throw new PlatformNotSupportedException("Requires Windows build 20348.");
using var self = Process.GetCurrentProcess();
var childStart = new ProcessStartInfo(self.MainModule!.FileName, "--quiet-child") { UseShellExecute = false, RedirectStandardInput = true, CreateNoWindow = true };
using var child = Process.Start(childStart)!;
try
{
    using var wave = Tone();
    using var player = new SoundPlayer(wave);
    // Capture only synthetic playback from our own executable; never open a microphone.
    var target = ToTarget(self, "Synthetic sound source");
    var unrelated = ToTarget(child, "Controlled silent source");
    var time = CaptureSource.ClockUs;
    var audible = AudioPreparation.CheckTrack(target, time, timeout.Token);
    var isolated = AudioPreparation.CheckTrack(unrelated, time, timeout.Token);
    player.Load();
    player.PlayLooping();
    var checkedTracks = await Task.WhenAll(audible, isolated);
    player.Stop();
    Console.WriteLine($"Playing target: {checkedTracks[0].State}, peak {checkedTracks[0].Peak:F3}, {checkedTracks[0].SampleMs} ms, {checkedTracks[0].Error}; silent target: {checkedTracks[1].State}, peak {checkedTracks[1].Peak:F3}, {checkedTracks[1].Error}.");
    Require(checkedTracks[0].State == Signal.SignalDetected && checkedTracks[0].SampleMs >= 2000, "target playback not detected");
    Require(checkedTracks[1].State == Signal.OpenWaiting && checkedTracks[1].Peak < .003, "other process must remain silent");
    Console.WriteLine("Native WASAPI probe passed: per-process playback and isolation from the other target.");
}
finally
{
    child.StandardInput.Close();
    if (!child.WaitForExit(2000)) child.Kill();
}

static CaptureTarget ToTarget(Process p, string name) => CaptureTarget.Process(new(name, p.Id,
    p.StartTime.ToUniversalTime(), p.MainModule!.FileName, 0, "local synthetic probe"));
static void Require(bool value, string message)
{
    if (!value) throw new InvalidOperationException(message);
}
static MemoryStream Tone()
{
    var stream = new MemoryStream();
    using var writer = new BinaryWriter(stream, System.Text.Encoding.ASCII, true);
    const int rate = 44100, bytes = rate * 2;
    writer.Write("RIFF"u8); writer.Write(bytes + 36); writer.Write("WAVEfmt "u8);
    writer.Write(16); writer.Write((ushort)1); writer.Write((ushort)1); writer.Write(rate);
    writer.Write(rate * 2); writer.Write((ushort)2); writer.Write((ushort)16);
    writer.Write("data"u8); writer.Write(bytes);
    for (int i = 0; i < rate; ++i) writer.Write((short)(Math.Sin(Math.PI * 2 * 523 * i / rate) * 600));
    stream.Position = 0;
    return stream;
}

sealed class RecoveryProbeSink : ICaptureRecoverySink
{
    internal int Stopped { get; private set; }
    internal List<uint> Epochs { get; } = [];
    internal List<AudioGap> Gaps { get; } = [];
    public ValueTask FormatOpened(Track track, SampleFormat format, CancellationToken ct) => ValueTask.CompletedTask;
    public ValueTask Frame(AudioFrame frame, CancellationToken ct) { Epochs.Add(frame.CaptureEpoch); return ValueTask.CompletedTask; }
    public ValueTask Gap(AudioGap gap, CancellationToken ct) { Gaps.Add(gap); return ValueTask.CompletedTask; }
    public ValueTask SourceStopped(CancellationToken ct) { Stopped++; return ValueTask.CompletedTask; }
}
