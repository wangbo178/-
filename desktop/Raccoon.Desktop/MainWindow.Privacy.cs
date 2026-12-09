using System.Diagnostics;
using System.Windows;
using System.Windows.Input;
using System.Windows.Interop;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private WindowPrivacy? _privacy;
    private CompactMeetingWindow? _compact;
    private bool _restoreCompact;
    private DesktopPreferences _desktopPreferences = DesktopPreferences.Default;
    private DesktopPreferences? _deferredPrivacyPreferences;
    private bool _privacyHidden;
    private long _privacyEpoch;

    private void InitializePrivacy()
    {
        var handle = new WindowInteropHelper(this).Handle;
        if (HwndSource.FromHwnd(handle) is { } source)
            _privacy = new WindowPrivacy(source, TogglePrivacy, RecheckProtection);
        ShortcutBox.ItemsSource = WindowPrivacy.Choices;
        ApplyDesktopPreferences(DesktopPreferences.Default);
        if (_privacy?.CheckProtection() == true)
        {
            ProtectionStatus.Text = "策略已应用 · 真实共享路径未验证";
            EnableCloud(true);
            MeetingSurface.Visibility = Visibility.Visible;
        }
        else
        {
            _protected = false;
            _privacyHidden = true;
            LockCover("未能验证 Windows 窗口保护。会议内容保持隐藏。");
        }
    }

    private void RecheckProtection()
    {
        if (_closing || _privacyHidden || _privacy?.CheckProtection() == true && _compact?.Recheck() != false) return;
        EnterPrivacy(protectionFailed: true);
    }

    private void PrivacyButtonClicked(object sender, RoutedEventArgs e) => TogglePrivacy();
    private void TogglePrivacy()
    {
        if (_closing) return;
        if (!_privacyHidden) { EnterPrivacy(protectionFailed: false); return; }
        if (_privacy?.CheckProtection() != true)
        {
            LockCover("未能验证 Windows 窗口保护。会议内容保持隐藏。");
            if (!IsVisible) Show();
            return;
        }
        _protected = true;
        if (_cloud is null) EnableCloud(true);
        ProtectionStatus.Text = "策略已应用 · 真实共享路径未验证";
        _privacyHidden = false;
        if (_deferredPrivacyPreferences is { } pending)
        {
            _deferredPrivacyPreferences = null;
            ApplyDesktopPreferences(pending);
        }
        PrivacyCover.Visibility = Visibility.Collapsed;
        MeetingSurface.Visibility = Visibility.Visible;
        if (!IsVisible) Show();
        if (_restoreCompact)
        {
            _restoreCompact = false;
            OpenCompactView();
        }
        UpdateAudioStart();
        UpdateQuestion();
        UpdateInsightControls();
        UpdateLifecycle();
        UpdateKnowledge();
        UpdateKnowledgeSearch();
    }

    private void LockCover(string message)
    {
        MeetingSurface.Visibility = Visibility.Collapsed;
        PrivacyCoverText.Text = message;
        PrivacyCover.Visibility = Visibility.Visible;
    }

    private void EnterPrivacy(bool protectionFailed)
    {
        _privacyHidden = true;
        _privacyEpoch++;
        if (protectionFailed) _protected = false;
        // Collapse the entire sensitive surface before callbacks or I/O.
        LockCover(protectionFailed
            ? "窗口保护失效。会议内容保持隐藏。"
            : "会议内容已隐藏。恢复前将重新检查窗口保护。");
        _restoreCompact = _compact?.IsVisible == true;
        _compact?.HideProtected();
        if (!protectionFailed && _privacy?.Shortcut is not null) Hide();
        Keyboard.ClearFocus();
        ShortcutBox.IsDropDownOpen = false;
        ExitPrompt.Visibility = Visibility.Collapsed;
        ClearDeviceList();
        ClearExport();
        ClearDocumentPreview();
        ClearSearchPreview();
        _knowledgeTransfer?.Cancel();
        KnowledgePath.Clear();
        KnowledgeConsent.IsChecked = false;
        PasswordBox.Clear();
        _displayEvidence = null;
        QuestionAnswer.Clear();
        QuestionAnswer.Visibility = Visibility.Collapsed;
        HideInsightDraft();
        HideDeep();
        LocalCaption.Text = RemoteCaption.Text = "";
        _questionLifetime?.Cancel();
        _ = StopInsights("隐私隐藏已触发。请按需重新开启分析。");
        if (protectionFailed || _desktopPreferences.OnHide == "stop")
        {
            _discardTranscription = true;
            _asrLifetime?.Cancel();
            _audioLifetime?.Cancel();
            AsrConsentBox.IsChecked = false;
            AsrStatus.Text = "隐私隐藏已停止本机采集；恢复显示后可手动重开。";
        }
    }

    private void OpenCompactView(object sender, RoutedEventArgs e) => OpenCompactView();
    private bool OpenCompactView()
    {
        if (_privacyHidden || !_protected) return false;
        if (_compact is null)
        {
            _compact = new CompactMeetingWindow(this, LocalCaption, RemoteCaption, InsightDraftBox, TogglePrivacy,
                () => { if (!_privacyHidden) EnterPrivacy(protectionFailed: true); });
            _compact.Closed += (_, _) => _compact = null;
        }
        if (_compact.ShowProtected()) return true;
        _compact.HideProtected();
        ProtectionStatus.Text = "辅助窗口未通过保护检查，已关闭该视图。";
        return false;
    }

    private void ApplyDesktopPreferences(DesktopPreferences prefs)
    {
        if (_privacyHidden && !_closing)
        {
            _deferredPrivacyPreferences = prefs;
            return;
        }
        _desktopPreferences = prefs;
        ShortcutBox.SelectedItem = prefs.Shortcut;
        StopCaptureOnHide.IsChecked = prefs.OnHide == "stop";
        if (_privacy?.TryShortcut(prefs.Shortcut) == true)
            PrivacySettingsStatus.Text = $"当前快捷键：{prefs.Shortcut}。再次按键恢复显示。";
        else
            PrivacySettingsStatus.Text = _privacy?.Shortcut is { } active
                ? $"所选快捷键不可用。仍可使用 {active}；可换一组后保存。"
                : "快捷键不可用。请换一组，或点击“紧急隐藏”。";
        UpdatePrivacySettings();
    }

    private void UpdatePrivacySettings()
    {
        PrivacySaveButton.IsEnabled = PrivacyReloadButton.IsEnabled = !_closing && !_privacyHidden && !_cloudBusy && _cloudUser is not null;
    }

    private async Task LoadDesktopPreferences(MeetingApi api, CancellationToken ct)
    {
        try { ApplyDesktopPreferences(await api.DesktopSettings(ct)); }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            PrivacySettingsStatus.Text = "暂时无法读取账号偏好，当前设置继续生效。";
        }
    }

    private async void ReloadPrivacyPreferences(object sender, RoutedEventArgs e) => await CloudAction(LoadDesktopPreferences);
    private async void SavePrivacyPreferences(object sender, RoutedEventArgs e)
    {
        if (ShortcutBox.SelectedItem is not string shortcut || _privacy is not { } privacy || _cloudUser is null) return;
        var onHide = StopCaptureOnHide.IsChecked == true ? "stop" : "continue";
        await CloudAction(async (api, ct) =>
        {
            if (!privacy.StageShortcut(shortcut))
            {
                PrivacySettingsStatus.Text = "该快捷键已被占用或无法注册，请换一组。";
                return;
            }
            try
            {
                var prefs = await api.SaveDesktopSettings(new(shortcut, onHide, _desktopPreferences.Version), ct);
                if (!_privacyHidden) privacy.CommitShortcut();
                ApplyDesktopPreferences(prefs);
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                PrivacySettingsStatus.Text = "未确认设置已保存，请重新加载账号偏好后再试。";
            }
            finally { privacy.CancelShortcut(); }
        });
    }

    private void DismissExitPrompt(object sender, RoutedEventArgs e) => ExitPrompt.Visibility = Visibility.Collapsed;
    private void ConfirmExit(object sender, RoutedEventArgs e) => CloseFromLauncher();

    private bool TestPrivacy()
    {
        if (_privacy is not { } active || !_protected || active.Shortcut is null || !OpenCompactView()) return false;
        using var otherSource = new HwndSource(new HwndSourceParameters("Raccoon privacy registration probe"));
        using var other = new WindowPrivacy(otherSource, () => {}, () => {});
        if (other.TryShortcut(active.Shortcut)) return false;
        var choice = WindowPrivacy.Choices.FirstOrDefault(candidate => candidate != active.Shortcut && other.TryShortcut(candidate));
        if (choice is null || active.TryShortcut(choice)) return false;
        var samples = new List<double>();
        for (var i = 0; i < 30; i++)
        {
            ExportText.Text = "synthetic private preview";
            ExportBody.Visibility = Visibility.Visible;
            var start = Stopwatch.GetTimestamp();
            if (!active.ProbeMessage() || !_privacyHidden || IsVisible || _compact?.IsVisible != false ||
                MeetingSurface.Visibility != Visibility.Collapsed || ExportText.Text != "") return false;
            samples.Add(Stopwatch.GetElapsedTime(start).TotalMilliseconds);
            if (!active.ProbeMessage() || _privacyHidden || !IsVisible || _compact?.IsVisible != true ||
                MeetingSurface.Visibility != Visibility.Visible || !active.CheckProtection()) return false;
        }
        samples.Sort();
        if (samples[28] > 300) return false;
        EnterPrivacy(protectionFailed: true);
        if (_protected || MeetingSurface.Visibility != Visibility.Collapsed ||
            !active.ProbeMessage() || !IsVisible || !_protected) return false;
        return true;
    }
}
