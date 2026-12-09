using System.Globalization;
using System.Text.Json;
using System.Windows;
using Raccoon.Desktop.Audio;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private CancellationTokenSource? _asrLifetime;
    private Task? _asrWork;
    private volatile bool _discardTranscription;
    private long _asrDeadlineUs;
    private bool _deferredClose;
    private long _asrOriginUs;
    private Guid _asrMeeting;
    private readonly CaptureEpochSequence _micEpochs = new(), _remoteEpochs = new();

    private void UpdateAsrStart()
    {
        if (StartAsrButton is null) return;
        StartAsrButton.IsEnabled = !_closing && !_privacyHidden && !_cloudBusy && _lifecycleIntent is null && _protected && _open?.Status == "ACTIVE" &&
            _syncTask?.IsCompleted == false && _audioLifetime is null && _asrLifetime is null &&
            AsrConsentBox.IsChecked == true && HasMicrophone && SelectedRemote() is not null;
    }
    private CaptureTarget? SelectedRemote() => DeviceMixBox.IsChecked == true
        ? OutputBox.SelectedItem is Endpoint endpoint ? CaptureTarget.Output(endpoint) : null
        : CaptureSource.SupportsProcessLoopback && AppBox.SelectedItem is MeetingApp app ? CaptureTarget.Process(app) : null;
    private void AsrConsentChanged(object sender, RoutedEventArgs e)
    {
        if (AsrConsentBox.IsChecked != true && _asrLifetime is not null)
        {
            _discardTranscription = true;
            _asrLifetime.Cancel();
            LocalCaption.Text = RemoteCaption.Text = "";
        }
        UpdateAsrStart();
    }

    private async void StartTranscription(object sender, RoutedEventArgs e)
    {
        if (!StartAsrButton.IsEnabled || _cloud is null || _open is null || _sync is null || SelectedRemote() is not { } remote) return;
        var follow = FollowDefaultMicBox.IsChecked == true;
        var mic = follow ? new CaptureTarget(Track.LocalMic, null, null) :
            MicBox.SelectedItem is Endpoint selected ? CaptureTarget.Microphone(selected) : null;
        if (mic is null) return;
        var micPolicy = new TrackPolicy(mic, follow, false);
        var remotePolicy = new TrackPolicy(remote, false, remote.Track == Track.RemoteApp && RebindMeetingAppBox.IsChecked == true);
        var record = _open;
        if (!DateTimeOffset.TryParse(record.StartedAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var started) ||
            DateTimeOffset.UtcNow - started > TimeSpan.FromHours(23))
        {
            AsrStatus.Text = "这条记录已超过可继续转写的时长，请创建新记录。";
            return;
        }
        if (_asrMeeting != record.MeetingId)
        {
            _asrMeeting = record.MeetingId;
            _asrOriginUs = CaptureSource.ClockUs - Math.Max(0L, (long)(DateTimeOffset.UtcNow - started).TotalMicroseconds);
        }
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(_cloudLifetime.Token);
        _discardTranscription = false;
        Interlocked.Exchange(ref _asrDeadlineUs, 0);
        _asrLifetime = lifetime;
        StartAsrButton.IsEnabled = AudioSelection.IsEnabled = StartAudioCheck.IsEnabled = false;
        StopAsrButton.IsEnabled = true;
        LocalCaption.Text = RemoteCaption.Text = "";
        AsrStatus.Text = "正在检查会议转写权限和音频来源";
        _asrWork = RunTranscription(record, micPolicy, remotePolicy, _sync, lifetime);
        await _asrWork;
        _asrWork = null;
    }

    private async Task RunTranscription(MeetingHeader record, TrackPolicy mic, TrackPolicy remote, MeetingSync sync,
        CancellationTokenSource lifetime)
    {
        string? failure = null;
        async ValueTask PersistGap(AudioGap gap, CancellationToken ct)
        {
            await Dispatcher.InvokeAsync(() =>
            {
                if (_discardTranscription || _closing || _open?.MeetingId != record.MeetingId || _sync != sync) return;
                var deadline = Interlocked.Read(ref _asrDeadlineUs);
                if (deadline != 0 && CaptureSource.ClockUs >= deadline) return;
                var source = gap.Track switch { Track.LocalMic => "local_mic", Track.RemoteApp => "remote_app", _ => "remote_device" };
                if (!sync.TryEnqueue("capture.gap", JsonSerializer.SerializeToElement(new
                    { source, start_ms = gap.StartMs, end_ms = gap.EndMs, reason = gap.Reason }), out _))
                    throw new CaptureFailure("QUEUE_FULL", "会议同步队列已满");
            }, System.Windows.Threading.DispatcherPriority.Normal, ct);
        }
        async ValueTask OnTranscript(TranscriptUpdate update, CancellationToken ct)
        {
            await Dispatcher.InvokeAsync(() =>
            {
                if (_discardTranscription || _closing || _open?.MeetingId != record.MeetingId || _sync != sync) return;
                var deadline = Interlocked.Read(ref _asrDeadlineUs);
                if (deadline != 0 && CaptureSource.ClockUs >= deadline) return;
                var caption = update.TrackId == "local_mic" ? LocalCaption : RemoteCaption;
                caption.Text = (update.TrackId == "local_mic" ? "本地：" : "远端：") + update.Text;
                if (!update.Final) return;
                var kind = update.Revision == 1 ? "transcript.final" : "transcript.revision";
                if (!sync.TryEnqueue(kind, JsonSerializer.SerializeToElement(new
                    {
                        segment_id = update.SegmentId,
                        revision = update.Revision,
                        source = update.TrackId,
                        start_ms = update.StartMs,
                        end_ms = update.EndMs,
                        text = update.Text
                    }), out _))
                    throw new CaptureFailure("QUEUE_FULL", "会议同步队列已满");
            }, System.Windows.Threading.DispatcherPriority.Normal, ct);
        }
        var phases = new Dictionary<Track, CapturePhase>();
        var shownEpochs = new Dictionary<Track, uint>();
        async Task RunTrack(TrackPolicy policy, CaptureEpochSequence epochs)
        {
            try
            {
                var track = policy.Selected.Track;
                await using var stream = new AsrTrack(_cloud!, record.MeetingId, track, OnTranscript, PersistGap,
                    () => !_discardTranscription, () =>
                    {
                        var deadline = Interlocked.Read(ref _asrDeadlineUs);
                        return deadline == 0 ? TimeSpan.FromSeconds(6) : TimeSpan.FromMicroseconds(deadline - CaptureSource.ClockUs);
                    });
                await new AudioTrackRecovery().Run(record.MeetingId, _asrOriginUs, policy, stream, (phase, epoch) =>
                {
                    _ = Dispatcher.InvokeAsync(() =>
                    {
                        if (lifetime.IsCancellationRequested || _closing || _asrLifetime != lifetime) return;
                        if (shownEpochs.TryGetValue(track, out var shown) && epoch < shown) return;
                        shownEpochs[track] = epoch;
                        var previous = phases.GetValueOrDefault(track);
                        phases[track] = phase;
                        if (phase == CapturePhase.WaitingForSource && previous != phase)
                            (track == Track.LocalMic ? LocalCaption : RemoteCaption).Text = "";
                        string Label(Track t) => phases.GetValueOrDefault(t) switch
                        {
                            CapturePhase.Active => "检测到声音", CapturePhase.WaitingForSignal => "等待声音",
                            CapturePhase.WaitingForSource when t == Track.LocalMic && mic.FollowDefaultMicrophone => "等待默认麦克风",
                            CapturePhase.WaitingForSource when t == Track.RemoteApp && remote.AllowSameAppRebind => "等待唯一可信会议进程",
                            CapturePhase.WaitingForSource => "等待原来源",
                            CapturePhase.Stopped => "已停止", _ => "正在打开"
                        };
                        AsrStatus.Text = $"麦克风：{Label(mic.Selected.Track)} · 会议声音：{Label(remote.Selected.Track)}";
                    });
                }, lifetime.Token, epochs, () => !_discardTranscription && !_closing);
            }
            catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
            catch (Exception error)
            {
                failure ??= error switch
                {
                    CaptureFailure { Code: "QUEUE_FULL" } => "待保存内容过多，已停止转写。请恢复云同步。",
                    AsrRemoteFailure { Message: "BUDGET_EXHAUSTED" or "BUDGET_NOT_CONFIGURED" } => "额度不足或尚未配置，已停止转写。",
                    AsrRemoteFailure { Message: "ASR_UPSTREAM_CREDENTIAL" } => "转写服务的云凭据不可用。",
                    CloudError { Message: "ASR_DISABLED" } => "系统尚未开启实时转写。",
                    _ => "转写已中断，请检查音频来源、云服务与额度。"
                };
                lifetime.Cancel();
            }
        }
        try
        {
            if (remote.Selected.App is { } selected)
            {
                var rules = await MeetingDiscoveryRules(lifetime.Token);
                if (!await Task.Run(() => AudioTargets.AllowedByRules(selected, rules), lifetime.Token))
                { failure = "所选会议软件已变化或不再获准，请重新扫描。"; return; }
                remote = remote with { DiscoveryRules = rules };
            }
            // Request permission before opening microphone or playback capture. The
            // actual tracks obtain separate single-use tickets with their stream IDs.
            await _cloud!.RequestTranscription(record.MeetingId, "local_mic", Guid.NewGuid(), 1, lifetime.Token);
            await Task.WhenAll(RunTrack(mic, _micEpochs), RunTrack(remote, _remoteEpochs));
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (CloudError e) { failure = e.Message == "ASR_DISABLED" ? "系统尚未开启实时转写。" : "该会议暂时无法开启实时转写。"; }
        catch (System.IO.InvalidDataException) { failure = "会议软件识别规则无效，未开启转写。"; }
        catch (Exception) { failure = "无法确认会议软件规则或连接转写服务。"; }
        finally
        {
            _asrLifetime = null;
            if (!_closing)
            {
                AsrConsentBox.IsChecked = false;
                StopAsrButton.IsEnabled = false;
                AsrStatus.Text = failure ?? "转写已停止，最终字幕将随会议记录保存。";
                AudioSelection.IsEnabled = true;
                UpdateAudioStart();
            }
        }
    }
    private void StopTranscription(object sender, RoutedEventArgs e)
    {
        _asrLifetime?.Cancel();
        StopAsrButton.IsEnabled = false;
        AsrStatus.Text = "正在停止采集并等待最后的字幕";
    }
    private static string CaptureGapLabel(CloudEvent e)
    {
        var prefix = $"#{e.EventSeq} · ";
        if (e.Payload.ValueKind != JsonValueKind.Object || !e.Payload.TryGetProperty("source", out var source) ||
            source.ValueKind != JsonValueKind.String || !e.Payload.TryGetProperty("start_ms", out var start) ||
            start.ValueKind != JsonValueKind.Number || !start.TryGetInt64(out var begin) || begin < 0 ||
            !e.Payload.TryGetProperty("end_ms", out var end) || end.ValueKind != JsonValueKind.Number ||
            !end.TryGetInt64(out var finish) || finish < begin) return prefix + "音轨出现间断";
        var label = source.GetString() switch { "local_mic" => "麦克风", "remote_app" => "会议软件", "remote_device" => "输出设备", _ => "音轨" };
        var reason = e.Payload.TryGetProperty("reason", out var why) && why.ValueKind == JsonValueKind.String ? why.GetString() : null;
        var detail = reason switch { "source_rebind" => "来源已恢复", "source_unavailable" => "停止前来源未恢复",
            "relay_disconnected" => "转写连接中断", _ => "采集间断" };
        return $"{prefix}{label} · {detail} · 会议开始后 {begin / 1000.0:F1}–{finish / 1000.0:F1} 秒";
    }
    private async Task CloseAfterTranscription()
    {
        if (_deferredClose) return;
        _deferredClose = true;
        try { if (_asrWork is not null) await _asrWork; }
        finally { _deferredClose = false; }
        Close();
    }
    private async Task CloseTranscription()
    {
        _asrLifetime?.Cancel();
        if (_asrWork is not null) await _asrWork;
    }
}
