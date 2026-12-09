using System.Net;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private sealed record ToolDraft(Guid Meeting, Guid Execution, Guid Owner, string Epoch);
    private ToolDraft? _toolDraft;
    private ToolExecution? _toolTask;
    private bool _toolStatusNeeded;

    private void ClearToolTasks()
    {
        _toolTask = null;
        _toolDraft = null;
        _toolStatusNeeded = false;
        ToolTaskText.Clear();
        ToolTaskHistory.ItemsSource = null;
        ToolTaskHistory.Visibility = Visibility.Collapsed;
        RemoteToolInputs.Visibility = RemoteToolResult.Visibility = Visibility.Collapsed;
        RemoteToolPicker.ItemsSource = null;
        RemoteToolArgs.Text = "{}";
        RemoteToolSchemaBox.Clear();
        RemoteToolResult.Clear();
        ToolTaskPreview.Text = ToolTaskStatus.Text = "";
        UpdateToolTaskControls();
    }

    private void UpdateToolTaskControls()
    {
        if (ToolTaskPanel is null) return;
        var visible = _cloud?.CapabilityExecutionsAvailable == true && _cloudUser.HasValue && _open is not null && _protected;
        ToolTaskPanel.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
        var canUse = visible && !_cloudBusy && !_closing && !_privacyHidden && _lifecycleIntent is null;
        var live = canUse && _open?.Status == "ACTIVE" && _syncTask?.IsCompleted == false;
        var waiting = _toolTask?.State is "WAITING_APPROVAL" or "PREPARED";
        var outgoing = _toolTask?.State is "DISPATCHED" or "CANCEL_REQUESTED";
        var unknown = _toolTask?.State is "UNKNOWN" or "INVALID_RESULT";
        ToolTaskText.IsEnabled = PreviewToolTaskButton.IsEnabled = live && _toolDraft is null && !waiting && !outgoing && !unknown && !_toolStatusNeeded;
        LoadRemoteToolsButton.IsEnabled = canUse;
        RemoteToolArgs.IsEnabled = PreviewRemoteToolButton.IsEnabled = PreviewToolTaskButton.IsEnabled && RemoteToolPicker.SelectedItem is RemoteTool;
        LoadToolTasksButton.IsEnabled = ToolTaskHistory.IsEnabled = canUse;
        ConfirmToolTaskButton.IsEnabled = live && waiting && !_toolStatusNeeded && _toolDraft?.Execution == _toolTask?.ExecutionId;
        CancelToolTaskButton.IsEnabled = canUse && (waiting || outgoing);
        CheckToolTaskButton.IsEnabled = canUse && (_toolTask is not null || _toolDraft is not null);
        DismissToolTaskButton.IsEnabled = canUse && (outgoing || unknown) && !_toolStatusNeeded;
    }

    private void ShowToolTask(ToolExecution task)
    {
        _toolTask = task;
        _toolStatusNeeded = false;
        ToolTaskPreview.Text = $"{task.Impact.Target}\n{task.Impact.Description}";
        ToolTaskStatus.Text = task.DisplayStatus;
        var isRemote=task.Name.StartsWith("mcp/",StringComparison.Ordinal);
        if(isRemote)ToolTaskPreview.Text+=$"\n最高预留费用：{task.Impact.MaxCostMicros} 微元";
        var result=isRemote&&task.Result.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null)?task.Result.GetRawText():"";
        RemoteToolResult.Text=result.Length>8000?result[..8000]+"…":result;
        RemoteToolResult.Visibility=result.Length>0?Visibility.Visible:Visibility.Collapsed;
        if (task.State is "WAITING_APPROVAL" or "PREPARED" && _toolDraft?.Execution != task.ExecutionId)
            ToolTaskStatus.Text += " · 请在发起窗口确认，或取消后重新预览。";
        if (task.State == "SUCCEEDED"&&!isRemote) ToolTaskText.Clear();
        UpdateToolTaskControls();
    }

    private void ToolTaskSelected(object sender, SelectionChangedEventArgs e)
    {
        if (ToolTaskHistory.SelectedItem is ToolExecution task) ShowToolTask(task);
    }

    private async void DismissToolTask(object sender,RoutedEventArgs e)
    {
        if(!DismissToolTaskButton.IsEnabled)return;
        await CloudAction(async (api,_)=>{
            if(_toolDraft?.Execution==_toolTask?.ExecutionId)await ReleaseToolLease(api);
            _toolTask=null;
            ToolTaskHistory.SelectedIndex=-1;
            ToolTaskPreview.Text="";
            RemoteToolResult.Clear();RemoteToolResult.Visibility=Visibility.Collapsed;
            ToolTaskStatus.Text="此操作仍可在近期记录中核对。";
        });
    }

    private async void PreviewToolTask(object sender, RoutedEventArgs e)
    {
        if (!PreviewToolTaskButton.IsEnabled || _open is not { } meeting || string.IsNullOrWhiteSpace(ToolTaskText.Text)) return;
        await PreviewTool(meeting,"tool/record-meeting-task@1.0.0",new { text=ToolTaskText.Text.Trim() });
    }

    private async void LoadRemoteTools(object sender,RoutedEventArgs e)
    {
        if(_open is not { } meeting)return;
        await CloudAction(async (api,ct)=>{
            var tools=await api.RemoteTools(meeting.MeetingId,ct);
            RemoteToolPicker.ItemsSource=tools;
            RemoteToolInputs.Visibility=tools.Length>0?Visibility.Visible:Visibility.Collapsed;
            RemoteToolPicker.SelectedIndex=tools.Length>0?0:-1;
            ToolTaskStatus.Text=tools.Length==0?"此会议暂无可用的远程工具。":"请选择工具，填写参数后预览。";
        });
    }

    private void RemoteToolSelected(object sender,SelectionChangedEventArgs e)
    {
        if(RemoteToolArgs is null)return;
        RemoteToolArgs.Text="{}";
        RemoteToolSchemaBox.Text=RemoteToolPicker.SelectedItem is RemoteTool tool?
            $"{(tool.SideEffect=="READ"?"只读":"可能写入远端数据")} · {tool.InputSchema}":"";
        UpdateToolTaskControls();
    }

    private async void PreviewRemoteTool(object sender,RoutedEventArgs e)
    {
        if(!PreviewRemoteToolButton.IsEnabled||_open is not { } meeting||RemoteToolPicker.SelectedItem is not RemoteTool tool)return;
        JsonElement input;
        try{
            using var parsed=JsonDocument.Parse(RemoteToolArgs.Text);
            input=parsed.RootElement.Clone();
            if(input.ValueKind!=JsonValueKind.Object)throw new JsonException();
        }catch(JsonException){ToolTaskStatus.Text="工具参数必须是有效的 JSON 对象。";return;}
        await PreviewTool(meeting,tool.Name,input);
    }

    private Task PreviewTool(MeetingHeader meeting,string name,object input)
    {
        return CloudAction(async (api, ct) =>
        {
            var owner = Guid.NewGuid();
            try
            {
                var lease = await api.AcquireAnalysis(meeting.MeetingId, owner, ct);
                var action = _toolDraft = new(meeting.MeetingId, Guid.NewGuid(), owner, lease.Epoch);
                _toolTask = null;
                ToolTaskPreview.Text = "";
                ShowToolTask(await api.ProposeTool(meeting.MeetingId, owner, lease.Epoch, action.Execution, Guid.NewGuid(), name,input,ct));
            }
            catch (CloudError error) when (!error.Retryable)
            {
                await ReleaseToolLease(api);
                ToolTaskStatus.Text = error.Message == "LEASE_HELD" ? "会议分析正在占用租约。请先暂停分析或等待其结束，再预览。" :
                    "无法预览，请确认会议状态和工具权限。";
            }
            catch when (!ct.IsCancellationRequested)
            {
                _toolStatusNeeded = _toolDraft is not null;
                ToolTaskStatus.Text = _toolStatusNeeded ? "未收到预览回执，请先核对状态。" : "未取得会议租约，请稍后再试。";
            }
        });
    }

    private async void ConfirmToolTask(object sender, RoutedEventArgs e)
    {
        if (!ConfirmToolTaskButton.IsEnabled || _toolTask is not { } task || _toolDraft is not { } action) return;
        await CloudAction(async (api, ct) =>
        {
            try
            {
                // Approval is an explicit click. Retry/status queries never generate a new execution ID.
                var prepared = task.State == "PREPARED" ? task : await api.DecideToolTask(action.Meeting, task, true, ct);
                ShowToolTask(prepared);
                if (prepared.State == "PREPARED" && !_privacyHidden && !_closing)
                    ShowToolTask(await api.DispatchToolTask(action.Meeting, action.Execution, ct));
                if (_toolTask?.State is not ("PREPARED" or "WAITING_APPROVAL")) await ReleaseToolLease(api);
            }
            catch (CloudError error) when (error.Message is "LEASE_FENCED" or "MEETING_NOT_ACTIVE" or "CAPABILITY_DEVICE_MISMATCH")
            {
                await ReleaseToolLease(api);
                ToolTaskStatus.Text = "会议状态或原租约已失效。请核对结果；若尚未保存，可取消后重新预览。";
            }
            catch when (!ct.IsCancellationRequested)
            {
                _toolStatusNeeded = true;
                ToolTaskStatus.Text = "未收到执行回执，请先核对结果。";
            }
        });
    }

    private async void LoadToolTasks(object sender, RoutedEventArgs e)
    {
        if (_open is not { } meeting) return;
        await CloudAction(async (api, ct) =>
        {
            var selected = _toolTask?.ExecutionId;
            var rows = await api.ToolExecutions(meeting.MeetingId, ct);
            ToolTaskHistory.ItemsSource = rows;
            ToolTaskHistory.Visibility = rows.Length>0 ? Visibility.Visible : Visibility.Collapsed;
            ToolTaskHistory.SelectedItem = rows.FirstOrDefault(x => x.ExecutionId == selected) ?? rows.FirstOrDefault();
            if(rows.Length==0) ToolTaskStatus.Text = "没有近期操作。";
        });
    }

    private async void CancelToolTask(object sender, RoutedEventArgs e)
    {
        if (_open is not { } meeting || _toolTask is not { } task) return;
        await CloudAction(async (api, ct) =>
        {
            await api.CancelToolTask(meeting.MeetingId, task.ExecutionId, ct);
            ShowToolTask(await api.ToolTaskStatus(meeting.MeetingId, task.ExecutionId, false, ct));
            if (_toolDraft?.Execution == task.ExecutionId) await ReleaseToolLease(api);
        });
    }

    private async void CheckToolTask(object sender, RoutedEventArgs e)
    {
        if (_open is not { } meeting || (_toolTask?.ExecutionId ?? _toolDraft?.Execution) is not { } id) return;
        await CloudAction(async (api, ct) =>
        {
            try
            {
                var current = await api.ToolTaskStatus(meeting.MeetingId, id, false, ct);
                if (current.State is "UNKNOWN" or "INVALID_RESULT") current = await api.ToolTaskStatus(meeting.MeetingId, id, true, ct);
                ShowToolTask(current);
                if (current.State is not ("PREPARED" or "WAITING_APPROVAL") && _toolDraft?.Execution == id) await ReleaseToolLease(api);
            }
            catch (CloudError e) when (e.Status == HttpStatusCode.NotFound)
            {
                if (_toolDraft?.Execution == id) await ReleaseToolLease(api);
                _toolStatusNeeded = false;
                ToolTaskStatus.Text = "未找到该操作，请刷新近期记录。";
            }
        });
    }

    private async Task ReleaseToolLease(MeetingApi api)
    {
        var action = _toolDraft;
        _toolDraft = null;
        if (action is null) return;
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            await api.ReleaseAnalysis(action.Meeting, action.Owner, action.Epoch, timeout.Token);
        }
        catch (Exception) { /* The lease still expires on the server. */ }
    }
}
