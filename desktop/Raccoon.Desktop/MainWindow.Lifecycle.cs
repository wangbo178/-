using System.IO;
using System.Net.Http;
using System.Windows;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private sealed record LifecycleIntent(string Action, Guid CommandId, string? Version);
    private LifecycleIntent? _lifecycleIntent;
    private string? _summaryStatus;
    private (Guid Meeting, string Format, string Text)? _export;

    private void UpdateLifecycle()
    {
        if (PauseResumeButton is null) return;
        var available = _open?.LifecycleAvailable == true && !_closing;
        var editable = available && !_cloudBusy && !_confirmingItem && _reviewRetry is null;
        var pending = _lifecycleIntent?.Action;
        var current = _open?.Status;
        LifecyclePanel.Visibility = available ? Visibility.Visible : Visibility.Collapsed;
        PauseResumeButton.Content = pending is "pause" or "resume" ? "重试保存状态" : current == "PAUSED" ? "恢复会议" : "暂停会议";
        EndMeetingButton.Content = pending == "end" ? "重试结束" : "结束并生成纪要";
        PauseResumeButton.IsEnabled = editable && (pending is "pause" or "resume" || pending is null && current is "ACTIVE" or "PAUSED");
        EndMeetingButton.IsEnabled = editable && (pending == "end" || pending is null && current is "ACTIVE" or "PAUSED");
        RetrySummaryButton.Content = pending == "retry-summary" ? "重试保存请求" : "重试生成纪要";
        RetrySummaryButton.IsEnabled = editable && (pending == "retry-summary" || pending is null && _summaryStatus == "FAILED");
        CheckSummaryButton.IsEnabled = available && !_cloudBusy && current is "ARCHIVED" or "FINALIZING";
        PreviewMarkdownButton.IsEnabled = PreviewJsonButton.IsEnabled = available && !_cloudBusy && current == "ARCHIVED";
        SaveExportButton.IsEnabled = !_cloudBusy && _export is not null;
        SaveNoteButton.IsEnabled = NoteBox.IsEnabled = !_cloudBusy && _lifecycleIntent is null && !_closing &&
            _syncTask?.IsCompleted == false && current is "ACTIVE" or "PAUSED";
        UpdateToolTaskControls();
    }

    private void ReadCloudState(EventPage page)
    {
        if (_sync is not { } sync || _open is not { } record ||
            !ulong.TryParse(page.LastEventSeq, out var latest) || sync.Cursor < latest ||
            !ulong.TryParse(page.RowVersion, out var version) ||
            ulong.TryParse(record.RowVersion, out var current) && version < current) return;
        if (page.Status is "ACTIVE" or "PAUSED" or "ARCHIVED" or "FINALIZING")
            ProjectMeeting(record, page.Status, page.RowVersion, page.LastEventSeq);
    }

    private void ProjectMeeting(MeetingHeader record, string status, string version, string seq)
    {
        if (ulong.TryParse(_open?.RowVersion, out var current) && ulong.TryParse(version, out var offered) && current > offered) return;
        _open = record with { Status = status, RowVersion = version, LastEventSeq = seq };
        if (record.Status == "ACTIVE" && status != "ACTIVE")
        {
            _discardTranscription = true;
            _asrLifetime?.Cancel();
            _questionLifetime?.Cancel();
            if (_insightsLifetime is not null) _ = StopInsights("会议已暂停或结束，分析已停止。");
        }
        if (status == "ARCHIVED") _summaryStatus = "SUCCEEDED";
        if (_lifecycleIntent is null)
            LifecycleStatus.Text = status switch
            {
                "PAUSED" => "已暂停",
                "FINALIZING" when _summaryStatus == "FAILED" => "纪要生成失败，可以重试。",
                "FINALIZING" => "会议已结束，云端正在生成纪要。",
                "ARCHIVED" => "会议已归档，纪要可以预览和导出。",
                _ => "会议进行中"
            };
        UpdateLifecycle();
        UpdateAsrStart();
        UpdateQuestion();
        UpdateInsightControls();
    }

    private void ShowLifecycleEvent(CloudEvent item)
    {
        // Fast pause/resume can appear in one page with an ACTIVE final state.
        if (_open is { Status:"ACTIVE" } record && item.Kind is ("meeting.paused" or "meeting.ended") &&
            ulong.TryParse(item.EventSeq, out var seq) && ulong.TryParse(record.LastEventSeq, out var seen) && seq > seen)
        {
            _discardTranscription = true;
            _asrLifetime?.Cancel();
            _questionLifetime?.Cancel();
            if (_insightsLifetime is not null) _ = StopInsights("会议状态有更新，请重新开启分析。");
        }
        switch (item.Kind)
        {
            case "meeting.summary-failed": _summaryStatus = "FAILED"; break;
            case "meeting.ended":
            case "meeting.summary-retried": _summaryStatus = "PENDING"; break;
            case "meeting.archived": _summaryStatus = "SUCCEEDED"; break;
        }
    }

    private async void PauseResumeMeeting(object sender, RoutedEventArgs e) =>
        await ChangeMeeting(_lifecycleIntent?.Action ?? (_open?.Status == "PAUSED" ? "resume" : "pause"));
    private async void EndMeeting(object sender, RoutedEventArgs e) => await ChangeMeeting("end");
    private async void RetrySummary(object sender, RoutedEventArgs e) => await ChangeMeeting("retry-summary");
    private async Task ChangeMeeting(string action)
    {
        if (_open is not { LifecycleAvailable: true } record || _sync is not { } sync || _confirmingItem || _reviewRetry is not null) return;
        await CloudAction(async (api, ct) =>
        {
            var intent = _lifecycleIntent ??= new(action, Guid.NewGuid(), null);
            if (intent.Action != action) return;
            LifecycleStatus.Text = action switch
            {
                "pause" => "已停止新的采集，正在保存暂停状态。",
                "end" => "已停止新的采集，正在保存结束状态。",
                _ => "正在保存请求。"
            };
            try
            {
                if (intent.Version is null)
                {
                    if (action is "pause" or "end")
                    {
                        Interlocked.Exchange(ref _asrDeadlineUs, Audio.CaptureSource.ClockUs + (action == "pause" ? 1_000_000 : 3_000_000));
                        _questionLifetime?.Cancel();
                        await Task.WhenAll(CloseTranscription(), StopInsights("会议采集已停止。"));
                        AsrConsentBox.IsChecked = false;
                    }
                    if (!await sync.WaitForDrain(TimeSpan.FromSeconds(6), ct))
                        throw new TimeoutException("会议待保存事件未确认");
                    intent = _lifecycleIntent = intent with { Version = _open!.RowVersion };
                }
                var ack = await api.Transition(record.MeetingId, action, intent.CommandId, intent.Version!, ct);
                if (ack.EventId != intent.CommandId) throw new InvalidDataException("会议状态回执不匹配");
                _lifecycleIntent = null;
                if (action == "retry-summary") _summaryStatus = "PENDING";
                ProjectMeeting(_open!, ack.Status, ack.RowVersion, ack.EventSeq);
            }
            catch (CloudError error) when (!error.Retryable || error.Message == "LIFECYCLE_UNAVAILABLE")
            {
                _lifecycleIntent = null;
                LifecycleStatus.Text = error.Message == "MEETING_VERSION_CONFLICT"
                    ? "云端记录有更新。请等同步后再次操作。"
                    : "云端未接受该操作，请检查会议状态和访问权限。";
            }
            catch (Exception error) when (error is HttpRequestException or IOException or TimeoutException or CloudError)
            {
                LifecycleStatus.Text = action switch
                {
                    "pause" => "本机已暂停，云端状态待保存。请重试。",
                    "end" => "本机采集已停止，结束状态待保存。请重试。",
                    _ => "未收到云端回执，请重试。"
                };
            }
        });
    }

    private async void CheckSummary(object sender, RoutedEventArgs e)
    {
        if (_open is not { } record) return;
        await CloudAction(async (api, ct) =>
        {
            var summary = await api.Summary(record.MeetingId, ct);
            _summaryStatus = summary.Status;
            LifecycleStatus.Text = summary.Status switch
            {
                "FAILED" when summary.ErrorCode is "BUDGET_EXHAUSTED" or "BUDGET_NOT_CONFIGURED" => "纪要额度不足或尚未配置，可在额度恢复后重试。",
                "FAILED" => "纪要生成失败，可以重试。原会议记录仍可查看。",
                "SUCCEEDED" => $"纪要已生成 · 截至事件 #{summary.SnapshotSeq}",
                _ => "云端正在处理纪要。"
            };
        });
    }

    private async void PreviewMarkdown(object sender, RoutedEventArgs e) => await PreviewSummary("markdown");
    private async void PreviewJson(object sender, RoutedEventArgs e) => await PreviewSummary("json");
    private async Task PreviewSummary(string format)
    {
        if (_open is not { Status: "ARCHIVED" } record) return;
        await CloudAction(async (api, ct) =>
        {
            ClearExport();
            var sections = new List<string>();
            if (format == "markdown")
            {
                if (ExportOverview.IsChecked == true) sections.Add("overview");
                if (ExportDecisions.IsChecked == true) sections.Add("decisions");
                if (ExportQuestions.IsChecked == true) sections.Add("questions");
            }
            if (format == "json" || ExportActions.IsChecked == true) sections.Add("actions");
            if (sections.Count == 0) throw new InvalidOperationException("请选择要导出的章节。");
            var privacyEpoch = _privacyEpoch;
            var preview = await api.Preview(record.MeetingId, format, sections.ToArray(), ct);
            if (_privacyHidden || privacyEpoch != _privacyEpoch) return;
            _export = (record.MeetingId, format, preview.Text);
            ExportText.Text = preview.Text;
            ExportBody.Visibility = Visibility.Visible;
        });
    }

    private async void SaveExport(object sender, RoutedEventArgs e)
    {
        if (_export is not { } export || export.Meeting != _open?.MeetingId) return;
        await CloudAction(async (_, ct) =>
        {
            var path = ExportPathBox.Text.Trim();
            var suffix = export.Format == "json" ? ".json" : ".md";
            if (!Path.IsPathFullyQualified(path) || path.Length < 4 ||
                !char.IsAsciiLetter(path[0]) || path[1] != ':' || path[2] is not ('\\' or '/') ||
                !Path.GetExtension(path).Equals(suffix, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException($"请输入本地盘的完整文件路径，文件名以 {suffix} 结尾。");
            try
            {
                path = Path.GetFullPath(path);
                await using var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.Asynchronous);
                await using var output = new StreamWriter(file);
                await output.WriteAsync(export.Text.AsMemory(), ct);
                LifecycleStatus.Text = "已保存本地副本。";
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
            {
                LifecycleStatus.Text = "无法保存。请选择可写且尚未存在的文件。";
            }
        });
    }
    private void ClearExport()
    {
        _export = null;
        ExportText.Clear();
        ExportPathBox.Clear();
        ExportBody.Visibility = Visibility.Collapsed;
    }
}
