using System.Windows;
using System.Windows.Controls;
using System.Runtime.InteropServices;
using Raccoon.Desktop.Audio;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private CancellationTokenSource? _audioLifetime;
    private Task? _audioWork;

    private async void ScanAudio(object sender, RoutedEventArgs args)
    {
        var micId = (MicBox.SelectedItem as Endpoint)?.Id;
        var renderId = (OutputBox.SelectedItem as Endpoint)?.Id;
        var prior = AppBox.SelectedItem as MeetingApp;
        await AudioOperation(false, async ct =>
        {
            AudioStatus.Text = "正在查找音频设备和已签名的会议程序";
            var (inputs, outputs) = await Task.Run(() => (AudioTargets.Endpoints(Wasapi.Capture), AudioTargets.Endpoints(Wasapi.Render)), ct);
            ct.ThrowIfCancellationRequested();
            MeetingApp[] apps;
            var discoveryFailed = false;
            try
            {
                var rules = await MeetingDiscoveryRules(ct);
                apps = await Task.Run(() => AudioTargets.MeetingApps(ct, rules), ct);
            }
            catch (Exception error) when (error is not OperationCanceledException)
            {
                apps = [];
                discoveryFailed = true;
            }
            ct.ThrowIfCancellationRequested();
            MicBox.ItemsSource = inputs;
            MicBox.SelectedItem = micId is null ? inputs.FirstOrDefault() : inputs.FirstOrDefault(e => e.Id == micId);
            OutputBox.ItemsSource = outputs;
            OutputBox.SelectedItem = renderId is null ? outputs.FirstOrDefault() : outputs.FirstOrDefault(e => e.Id == renderId);
            AppBox.ItemsSource = apps;
            AppBox.SelectedItem = prior is null ? (apps.Length == 1 ? apps[0] : null) :
                apps.FirstOrDefault(a => a.Pid == prior.Pid && a.StartedUtc == prior.StartedUtc);
            AudioStatus.Text = $"找到 {inputs.Length} 个麦克风、{outputs.Length} 个输出设备和 {apps.Length} 个会议进程树。";
            if (discoveryFailed) AudioStatus.Text += " 暂时无法确认会议软件规则，请检查连接后重试。";
            if (micId is not null && MicBox.SelectedItem is null || prior is not null && AppBox.SelectedItem is null ||
                renderId is not null && OutputBox.SelectedItem is null)
                AudioStatus.Text += " 上次选择已断开，请重新选择来源。";
        });
    }

    private async void CheckAudio(object sender, RoutedEventArgs args)
    {
        var remote = SelectedRemote();
        if (remote is null) return;
        await AudioOperation(true, async ct =>
        {
            AudioStatus.Text = "正在本地检测两路声音";
            MicStatus.Text = RemoteStatus.Text = "";
            var mic = await ResolveMicrophone(ct);
            if (mic is null) { AudioStatus.Text = "没有可用的所选麦克风。"; return; }
            if (remote.App is { } selected)
            {
                var rules = await MeetingDiscoveryRules(ct);
                if (!await Task.Run(() => AudioTargets.AllowedByRules(selected, rules), ct))
                { AudioStatus.Text = "所选会议软件已变化或不再获准，请重新扫描。"; return; }
            }
            var result = await AudioPreparation.Check(mic, remote, ct);
            ct.ThrowIfCancellationRequested();
            MicStatus.Text = Describe("麦克风", result.MicrophoneCheck);
            RemoteStatus.Text = Describe(remote.Track == Track.RemoteDevice ? "输出设备混音" : "会议进程树", result.RemoteCheck);
            AudioStatus.Text = "检测已结束，设备已关闭。";
        });
    }

    private Task<AudioDiscoveryRules> MeetingDiscoveryRules(CancellationToken ct) =>
        _cloudUser.HasValue && _cloud is { AudioDiscoveryAvailable: true } api
            ? api.WindowsAudioDiscovery(ct)
            : Task.FromResult(AudioDiscoveryRules.BuiltIn);

    private async Task AudioOperation(bool check, Func<CancellationToken, Task> action)
    {
        if (_audioLifetime is not null || _asrLifetime is not null || _closing || _privacyHidden) return;
        using var lifetime = new CancellationTokenSource();
        _audioLifetime = lifetime;
        AudioSelection.IsEnabled = StartAudioCheck.IsEnabled = false;
        StopAudioCheck.IsEnabled = check;
        _audioWork = Work();
        await _audioWork;
        _audioWork = null;
        return;

        async Task Work()
        {
            try { await action(lifetime.Token); }
            catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { if (!_closing) AudioStatus.Text = "已停止检测。"; }
            catch (Exception) { if (!_closing) AudioStatus.Text = "无法检查音频来源，请确认设备已连接后重新扫描。"; }
            finally
            {
                _audioLifetime = null;
                if (!_closing)
                {
                    AudioSelection.IsEnabled = true;
                    StopAudioCheck.IsEnabled = false;
                    UpdateAudioStart();
                }
            }
        }
    }

    private static string Describe(string name, TrackCheck check) => check.State switch
    {
        Signal.SignalDetected => $"{name}：检测到声音 · {check.SampleMs / 1000.0:F1} 秒 · 电平 {check.Rms:P1} · 峰值 {check.Peak:P1} · 削波 {check.ClippedSamples} · 缺口 {check.Gaps}",
        Signal.OpenWaiting => $"{name}：已打开，未检测到声音。请确认来源正在播放或说话。",
        _ => $"{name}：未能完成检测（{check.Error}）。请重新扫描或选择来源。"
    };
    private void CancelAudioCheck(object sender, RoutedEventArgs args) => _audioLifetime?.Cancel();
    private void AudioSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (MicStatus is not null && _audioLifetime is null)
        {
            MicStatus.Text = RemoteStatus.Text = "";
            AudioStatus.Text = "来源已更新，可重新检测。";
        }
        UpdateAudioStart();
    }
    private void AudioScopeChanged(object sender, RoutedEventArgs e)
    {
        if (OutputBox is null || AppBox is null) return;
        var mix = DeviceMixBox.IsChecked == true;
        OutputBox.Visibility = mix ? Visibility.Visible : Visibility.Collapsed;
        AppBox.Visibility = mix ? Visibility.Collapsed : Visibility.Visible;
        if (RebindMeetingAppBox is not null) RebindMeetingAppBox.Visibility = mix ? Visibility.Collapsed : Visibility.Visible;
        if (MicStatus is not null) MicStatus.Text = RemoteStatus.Text = "";
        UpdateAudioStart();
    }
    private bool HasMicrophone => FollowDefaultMicBox?.IsChecked == true || MicBox?.SelectedItem is Endpoint;
    private void AudioRebindPolicyChanged(object sender, RoutedEventArgs e)
    {
        if (MicBox is not null) MicBox.IsEnabled = FollowDefaultMicBox?.IsChecked != true;
        UpdateAudioStart();
    }
    private Task<CaptureTarget?> ResolveMicrophone(CancellationToken ct)
    {
        if (FollowDefaultMicBox.IsChecked != true)
            return Task.FromResult(MicBox.SelectedItem is Endpoint selected ? CaptureTarget.Microphone(selected) : null);
        return Task.Run(() =>
        {
            try
            {
                var devices = AudioTargets.Endpoints(Wasapi.Capture);
                var endpoint = devices.FirstOrDefault(d => d.Communications) ?? devices.FirstOrDefault(d => d.Console);
                return endpoint is null ? null : CaptureTarget.Microphone(endpoint);
            }
            catch (COMException error) when (AudioTrackRecovery.IsRecoverable(error)) { return null; }
        }, ct);
    }
    private void UpdateAudioStart()
    {
        if (StartAudioCheck is null) return;
        StartAudioCheck.IsEnabled = !_privacyHidden && _audioLifetime is null && _asrLifetime is null && HasMicrophone &&
            (DeviceMixBox.IsChecked == true ? OutputBox.SelectedItem is Endpoint
                : CaptureSource.SupportsProcessLoopback && AppBox.SelectedItem is MeetingApp);
        UpdateAsrStart();
    }
    private async Task CloseAudio()
    {
        _audioLifetime?.Cancel();
        if (_audioWork is not null) await _audioWork;
    }
}
