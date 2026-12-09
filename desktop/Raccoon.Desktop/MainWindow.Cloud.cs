using System.ComponentModel;
using System.Net;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private readonly CancellationTokenSource _cloudLifetime = new();
    private MeetingApi? _cloud;
    private MeetingSync? _sync;
    private Task? _syncTask;
    private CancellationTokenSource? _syncLifetime;
    private Guid? _cloudUser;
    private Guid? _deviceToConfirm;
    private MeetingHeader? _open;
    private (Guid Command, string Title)? _pendingCreate;
    private bool _cloudBusy;
    private bool _closing;
    private bool _closingFromLauncher;
    private bool _protected;

    private void EnableCloud(bool protectedWindow)
    {
        _protected = protectedWindow;
        if (!protectedWindow) return;
        try
        {
            var origin = Environment.GetEnvironmentVariable("RACCOON_API_ORIGIN") ?? "http://127.0.0.1:3210";
            _cloud = new MeetingApi(new Uri(origin.TrimEnd('/') + "/"));
            CloudPanel.IsEnabled = true;
        }
        catch (ArgumentException) { CloudStatus.Text = "云服务地址无效"; }
        catch (UriFormatException) { CloudStatus.Text = "云服务地址无效"; }
    }

    private async void LoginCloud(object sender, RoutedEventArgs e)
    {
        var credential = PasswordBox.Password;
        PasswordBox.Clear();
        await CloudAction(async (api, ct) =>
        {
            _cloudUser = await api.Login(EmailBox.Text.Trim(), credential, _cloudUser, ct);
            ClearDeviceList();
            DevicesButton.Visibility = api.DeviceSessionsAvailable ? Visibility.Visible : Visibility.Collapsed;
            CloudStatus.Text = "已登录";
            await LoadDesktopPreferences(api, ct);
            await LoadCaptionSize(api, ct);
            if (_sync is not null && (_syncTask is null || _syncTask.IsCompleted)) StartSync(_sync, _open!);
            await LoadRecords(api, ct);
        });
    }

    private async void RefreshRecords(object sender, RoutedEventArgs e) => await CloudAction(LoadRecords);
    private async Task LoadRecords(MeetingApi api, CancellationToken ct)
    {
        var records = await api.List(ct);
        ct.ThrowIfCancellationRequested();
        var previous = (RecordsBox.SelectedItem as MeetingHeader)?.MeetingId ?? _open?.MeetingId;
        RecordsBox.ItemsSource = records;
        RecordsBox.SelectedItem = records.FirstOrDefault(record => record.MeetingId == previous) ?? records.FirstOrDefault();
    }

    private async void OpenRecord(object sender, RoutedEventArgs e)
    {
        if (RecordsBox.SelectedItem is not MeetingHeader record) return;
        await CloudAction(async (_, _) =>
        {
            if (_open?.MeetingId == record.MeetingId)
            {
                if (_syncTask is null || _syncTask.IsCompleted) StartSync(_sync!, record);
                return;
            }
            RequireSaved();
            await SelectRecord(record);
        });
    }

    private async void CreateRecord(object sender, RoutedEventArgs e)
    {
        await CloudAction(async (api, ct) =>
        {
            RequireSaved();
            var title = TitleBox.Text.Trim();
            if (_pendingCreate is null && (!ConsentBox.IsChecked.GetValueOrDefault() || title.Length == 0))
            {
                CloudStatus.Text = "请填写标题并确认云端保存";
                return;
            }
            var attempt = _pendingCreate ??= (Guid.NewGuid(), title);
            try
            {
                var created = await api.Create(attempt.Command, attempt.Title, ct);
                ct.ThrowIfCancellationRequested();
                _pendingCreate = null;
                TitleBox.Clear();
                ConsentBox.IsChecked = false;
                await SelectRecord(created);
                await LoadRecords(api, ct);
            }
            catch (CloudError error) when (!error.Retryable) { _pendingCreate = null; throw; }
        });
    }

    private async void LogoutCloud(object sender, RoutedEventArgs e)
    {
        await CloudAction(async (api, ct) =>
        {
            RequireSaved();
            await ReleaseToolLease(api);
            await StopSync();
            _pendingCreate = null;
            _sync = null;
            _open = null;
            ClearToolTasks();
            _summaryStatus = null;
            ClearExport();
            _cloudUser = null;
            ClearDeviceList();
            DevicesButton.Visibility = Visibility.Collapsed;
            ApplyDesktopPreferences(DesktopPreferences.Default);
            ApplyCaptionSize(null);
            ClearKnowledge();
            ClearSearchPreview();
            SearchLibraryBox.ItemsSource = null;
            SearchQueryBox.Clear();
            AskWithKnowledgeBox.IsChecked = false;
            ClearQuestion();
            ClearReview();
            RecordsBox.ItemsSource = null;
            CloudEvents.Items.Clear();
            NoteBox.Clear();
            MeetingTitle.Text = "未打开记录";
            CloudStatus.Text = "已退出";
            await api.Logout(ct);
        });
    }

    private async void ToggleDevices(object sender, RoutedEventArgs e)
    {
        if (DevicesPanel.Visibility == Visibility.Visible) { ClearDeviceList(); return; }
        await CloudAction(async (api, ct) =>
        {
            await LoadDevices(api, ct);
            if (!_privacyHidden) DevicesPanel.Visibility = Visibility.Visible;
        });
    }

    private async void RefreshDevices(object sender, RoutedEventArgs e) => await CloudAction(LoadDevices);
    private async Task LoadDevices(MeetingApi api, CancellationToken ct)
    {
        var devices = await api.Devices(ct);
        ct.ThrowIfCancellationRequested();
        if (!_privacyHidden) DevicesList.ItemsSource = devices;
    }

    private void SelectDevice(object sender, SelectionChangedEventArgs e)
    {
        ResetDeviceConfirmation();
        RevokeDeviceButton.IsEnabled = DevicesList.SelectedItem is DeviceSession { Current: false };
    }

    private async void RevokeDevice(object sender, RoutedEventArgs e)
    {
        if (_privacyHidden || DevicesList.SelectedItem is not DeviceSession { Current: false } device) return;
        if (_deviceToConfirm != device.DeviceId)
        {
            _deviceToConfirm = device.DeviceId;
            RevokeDeviceButton.Content = "确认撤销";
            DeviceConfirmation.Visibility = Visibility.Visible;
            return;
        }
        ResetDeviceConfirmation();
        await CloudAction(async (api, ct) =>
        {
            await api.RevokeDevice(device.DeviceId, ct);
            CloudStatus.Text = "已撤销该设备登录";
            await LoadDevices(api, ct);
        });
    }

    private void ClearDeviceList()
    {
        DevicesPanel.Visibility = Visibility.Collapsed;
        DevicesList.ItemsSource = null;
        ResetDeviceConfirmation();
    }
    private void ResetDeviceConfirmation()
    {
        _deviceToConfirm = null;
        RevokeDeviceButton.Content = "撤销所选登录";
        DeviceConfirmation.Visibility = Visibility.Collapsed;
    }

    private async Task SelectRecord(MeetingHeader record)
    {
        if (_cloud is not null) await ReleaseToolLease(_cloud);
        await StopInsights("主动建议未开启。");
        await StopSync();
        _cloudLifetime.Token.ThrowIfCancellationRequested();
        _open = record;
        ClearToolTasks();
        _summaryStatus = null;
        ClearExport();
        ClearQuestion();
        ClearReview();
        AsrConsentBox.IsChecked = false;
        LocalCaption.Text = RemoteCaption.Text = "";
        MeetingTitle.Text = record.Title;
        CloudEvents.Items.Clear();
        NoteBox.Clear();
        _sync = new MeetingSync(_cloud!, record.MeetingId);
        StartSync(_sync, record);
    }
    private void StartSync(MeetingSync sync, MeetingHeader record)
    {
        _syncLifetime?.Dispose();
        _syncLifetime = CancellationTokenSource.CreateLinkedTokenSource(_cloudLifetime.Token);
        CloudStatus.Text = "正在从云端补拉";
        _syncTask = RunSync(sync, _syncLifetime.Token);
        SaveNoteButton.IsEnabled = NoteBox.IsEnabled = _protected && record.Status is "ACTIVE" or "PAUSED";
        UpdateAsrStart();
        UpdateQuestion();
        UpdateInsightControls();
        UpdateLifecycle();
    }

    private async Task RunSync(MeetingSync sync, CancellationToken ct)
    {
        try { await sync.Run(ShowConfirmed, status => { CloudStatus.Text = status; UpdateInsightControls(); }, ct, ReadCloudState); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (CloudError e) when (e.Status is HttpStatusCode.Forbidden or HttpStatusCode.NotFound or HttpStatusCode.Unauthorized)
        {
            _discardTranscription = true;
            _asrLifetime?.Cancel();
            ClearQuestion();
            ClearReview();
            ClearToolTasks();
            ClearExport();
            ClearSearchPreview();
            CloudEvents.Items.Clear();
            NoteBox.Clear();
            LocalCaption.Text = RemoteCaption.Text = "";
            sync.ResetReplay();
            CloudStatus.Text = $"云记录访问中止，请使用原账号重新登录 · 待保存 {sync.Pending} 条";
        }
        catch (Exception)
        {
            CloudStatus.Text = $"云同步已停止，请重新打开记录再试 · 待保存 {sync.Pending} 条";
        }
        finally { SaveNoteButton.IsEnabled = NoteBox.IsEnabled = false; _asrLifetime?.Cancel(); _questionLifetime?.Cancel();
            await StopInsights("主动建议未开启。"); UpdateAsrStart(); UpdateQuestion(); }
    }
    private async Task StopSync()
    {
        _syncLifetime?.Cancel();
        if (_syncTask is not null) await _syncTask;
        _syncLifetime?.Dispose();
        _syncLifetime = null;
        _syncTask = null;
    }
    private void ShowConfirmed(IReadOnlyList<CloudEvent> events)
    {
        ApplyQuestionEvents(events);
        FeedInsightEvents(events);
        foreach (var e in events)
        {
            ShowLifecycleEvent(e);
            if (e.Kind == "meeting.note" && e.Payload.ValueKind == JsonValueKind.Object &&
                e.Payload.TryGetProperty("text", out var note) && note.ValueKind == JsonValueKind.String)
                CloudEvents.Items.Add($"#{e.EventSeq} · {note.GetString()}");
            else if (e.Kind == "meeting.created") CloudEvents.Items.Add($"#{e.EventSeq} · 会议记录已创建");
            else if (e.Kind is "transcript.final" or "transcript.revision" && e.Payload.TryGetProperty("text", out var sentence) &&
                    sentence.ValueKind == JsonValueKind.String)
                CloudEvents.Items.Add($"#{e.EventSeq} · {sentence.GetString()}");
            else if (e.Kind == "capture.gap") CloudEvents.Items.Add(CaptureGapLabel(e));
            else if (e.Kind == "insight.published" && e.Payload.TryGetProperty("text",out var insight) && insight.ValueKind==JsonValueKind.String)
                CloudEvents.Items.Add($"#{e.EventSeq} · 已保存建议：{insight.GetString()}");
            else if (e.Kind=="insight.knowledge_saved") CloudEvents.Items.Add($"#{e.EventSeq} · 已保存知识库分析");
            else if (e.Kind is "decision.knowledge_confirmed" or "action.knowledge_confirmed")
                CloudEvents.Items.Add($"#{e.EventSeq} · 已确认知识库分析事项");
            else if (e.Kind is "decision.confirmed" or "action.confirmed" && e.Payload.TryGetProperty("text",out var confirmed) &&
                     confirmed.ValueKind==JsonValueKind.String)
                CloudEvents.Items.Add(ConfirmationLabel(e));
            else CloudEvents.Items.Add($"#{e.EventSeq} · {e.Kind}");
            if (CloudEvents.Items.Count > 200) CloudEvents.Items.RemoveAt(0);
        }
        UpdateConfirmedLabels();
    }
    private void SaveNote(object sender, RoutedEventArgs e)
    {
        var text = NoteBox.Text.Trim();
        if (!SaveNoteButton.IsEnabled || _cloudBusy || text.Length == 0 || _sync is null || _syncTask?.IsCompleted != false) return;
        if (!_sync.TryEnqueue("meeting.note", JsonSerializer.SerializeToElement(new { text }), out _))
        {
            CloudStatus.Text = "待保存队列已满，请先恢复云连接";
            return;
        }
        CloudStatus.Text = $"备注待保存 {_sync.Pending} 条";
        NoteBox.Clear();
    }
    private void RequireSaved()
    {
        if(_confirmingItem||_reviewRetry is not null)throw new InvalidOperationException("请先完成当前事项确认，或重新打开此记录核对云端结果。");
        if (_lifecycleIntent is not null) throw new InvalidOperationException("请先重试保存会议状态。");
        if (_asrLifetime is not null) throw new InvalidOperationException("请先停止当前会议的实时转写");
        if (_sync?.Pending > 0) throw new InvalidOperationException("请先等待当前记录保存完成");
    }
    private async Task CloudAction(Func<MeetingApi, CancellationToken, Task> action)
    {
        if (_cloudBusy || _cloud is null || _closing || _privacyHidden || !_protected) return;
        _cloudBusy = true;
        UpdatePrivacySettings();
        UpdateKnowledge();
        UpdateKnowledgeSearch();
        LoginButton.IsEnabled = RecordControls.IsEnabled = false;
        UpdateLifecycle();
        UpdateAsrStart();
        UpdateQuestion();
        UpdateInsightControls();
        try { await action(_cloud, _cloudLifetime.Token); }
        catch (OperationCanceledException) when (_cloudLifetime.IsCancellationRequested) { }
        catch (InvalidOperationException e) { CloudStatus.Text = e.Message; }
        catch (Exception)
        {
            CloudStatus.Text = _pendingCreate is null ? "操作未完成，请检查连接和会议访问权限" : "未收到创建回执，点击重试会复用同一请求";
        }
        finally
        {
            LoginButton.IsEnabled = !_closing;
            RecordControls.IsEnabled = !_closing && _cloudUser.HasValue;
            CreateButton.Content = _pendingCreate is null ? "创建记录" : "重试创建";
            TitleBox.IsReadOnly = _pendingCreate.HasValue;
            ConsentBox.IsEnabled = !_pendingCreate.HasValue;
            _cloudBusy = false;
            UpdatePrivacySettings();
            UpdateKnowledge();
            UpdateKnowledgeSearch();
            UpdateLifecycle();
            UpdateAsrStart();
            UpdateQuestion();
            UpdateInsightControls();
        }
    }
    private void OnClosing(object? sender, CancelEventArgs e)
    {
        if (_asrLifetime is not null)
        {
            e.Cancel = true;
            _asrLifetime.Cancel();
            _ = CloseAfterTranscription();
            return;
        }
        if (!_closingFromLauncher && (_sync?.Pending > 0 || _lifecycleIntent is not null))
        {
            e.Cancel = true;
            ExitPrompt.Visibility = Visibility.Visible;
        }
    }
    internal void CloseFromLauncher()
    {
        _closingFromLauncher = true;
        if (_asrLifetime is not null) _discardTranscription = true;
        Close();
    }
    private async Task CloseCloud()
    {
        _closing = true;
        _cloudLifetime.Cancel();
        await StopSync();
        _cloud?.Dispose();
    }
}
