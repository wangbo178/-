using System.IO;
using System.Text.Json;
using System.Threading.Channels;
using System.Windows;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private CancellationTokenSource? _insightsLifetime;
    private Channel<CloudEvent[]>? _insightInput;
    private Task? _insightFeed;
    private Task? _insightRenew;
    private AnalysisLease? _insightLease;
    private Guid? _insightMeeting;
    private (Guid TaskId,InsightDraft Draft)? _insightDraft;
    private readonly Dictionary<Guid,CancellationTokenSource> _insightRequests = [];
    private readonly SemaphoreSlim _insightToggle = new(1,1);
    private bool _insightPublishing;
    private bool _quickInsightsEnabled;
    private bool CanStartAnalysis() => !_closing && !_privacyHidden && !_cloudBusy && _lifecycleIntent is null && _protected && _open?.Status=="ACTIVE" &&
        _syncTask?.IsCompleted==false && ulong.TryParse(_open.LastEventSeq,out var watermark) && _sync?.Cursor>=watermark &&
        _questionLifetime is null;

    private void UpdateInsightControls()
    {
        if (EnableInsightsButton is null) return;
        EnableInsightsButton.IsEnabled = CanStartAnalysis()&&!_quickInsightsEnabled&&_insightToggle.CurrentCount==1;
        DisableInsightsButton.IsEnabled = !_closing && _insightsLifetime is not null && _insightToggle.CurrentCount==1;
        PublishInsightButton.IsEnabled = !_closing && !_cloudBusy && _lifecycleIntent is null && !_insightPublishing && _insightsLifetime is not null && _insightDraft.HasValue;
        UpdateDeepControls();
    }
    private async void EnableInsights(object sender,RoutedEventArgs e)
    {
        if(EnableInsightsButton.IsEnabled)await EnsureAnalysis(true);
    }
    private async Task<bool> EnsureAnalysis(bool quick)
    {
        if (!CanStartAnalysis()||_cloud is null||_open is null||!await _insightToggle.WaitAsync(0))return false;
        if(_insightsLifetime is { } running)
        {
            try
            {
                if(quick&&!_quickInsightsEnabled&&_insightMeeting is { } current)
                {
                    await _agent.Send(current,"analysis.enable",new{quick=true},running.Token);
                    _quickInsightsEnabled=true;InsightStatus.Text="主动建议已开启。";
                }
                return !running.IsCancellationRequested;
            }
            catch(Exception){await StopInsightsCore("分析连接已断开。");return false;}
            finally{_insightToggle.Release();UpdateInsightControls();UpdateQuestion();}
        }
        var meeting=_open.MeetingId;
        var api=_cloud;
        var lifetime=CancellationTokenSource.CreateLinkedTokenSource(_cloudLifetime.Token);
        _insightsLifetime=lifetime;
        UpdateInsightControls();UpdateQuestion();
        InsightStatus.Text="正在启动主动建议";
        try
        {
            if (!_agent.IsConnected)
            {
                if(!ConnectButton.IsEnabled)throw new InvalidOperationException("Agent 正在连接");
                if(!await ConnectAsync())throw new IOException("Agent unavailable");
            }
            _insightMeeting=meeting;
            _insightLease=await api.AcquireAnalysis(meeting,_analysisOwner,lifetime.Token);
            await _agent.Send(meeting,"session.start",new { },lifetime.Token);
            _insightInput=Channel.CreateBounded<CloudEvent[]>(new BoundedChannelOptions(8) {SingleReader=true,SingleWriter=true});
            foreach(var item in _questionData.Snapshot(24,16_500))
                await _agent.Send(meeting,"transcript.confirmed",new
                {segment_id=item.Id,revision=item.Revision,source=item.Source,start_ms=item.Start,end_ms=item.End,text=item.Text,replay=true},lifetime.Token);
            // The recovered rows restore context only. New durable rows activate the candidate pipeline.
            await _agent.Send(meeting,"analysis.enable",new {quick},lifetime.Token);
            _quickInsightsEnabled=quick;
            _insightFeed=FeedInsights(meeting,_insightInput.Reader,lifetime.Token);
            _insightRenew=RenewInsights(api,meeting,_insightLease.Epoch,lifetime.Token);
            if(quick)InsightStatus.Text="主动建议已开启，等待新的已保存转写。";
            return true;
        }
        catch (Exception)
        {
            await StopInsightsCore("主动建议未能开启，请检查连接和分析租约。");
            return false;
        }
        finally{_insightToggle.Release();UpdateInsightControls();UpdateQuestion();}
    }

    private async Task FeedInsights(Guid meeting,ChannelReader<CloudEvent[]> input,CancellationToken ct)
    {
        try
        {
            await foreach(var page in input.ReadAllAsync(ct).ConfigureAwait(false))
                foreach(var e in page)await _agent.Send(meeting,"transcript.confirmed",e.Payload,ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when(ct.IsCancellationRequested){}
        catch (Exception) { _=Dispatcher.InvokeAsync(()=>_ = StopInsights("Agent 收不到转写，主动建议已停止。")); }
    }
    private async Task RenewInsights(MeetingApi api,Guid meeting,string epoch,CancellationToken ct)
    {
        try
        {
            while(!ct.IsCancellationRequested)
            {
                await Task.Delay(TimeSpan.FromSeconds(20),ct);
                await api.RenewAnalysis(meeting,_analysisOwner,epoch,ct);
            }
        }
        catch (OperationCanceledException) when(ct.IsCancellationRequested){}
        catch (Exception) { _=Dispatcher.InvokeAsync(()=>_ = StopInsights("分析租约已失效，主动建议已停止。")); }
    }
    private async void DisableInsights(object sender,RoutedEventArgs e) => await StopInsights("主动建议已停止。");
    private async Task StopInsights(string status)
    {
        _insightsLifetime?.Cancel();
        await _insightToggle.WaitAsync();
        try{await StopInsightsCore(status);}
        finally{_insightToggle.Release(); UpdateInsightControls();UpdateQuestion();}
    }
    private async Task StopInsightsCore(string status)
    {
        var lifetime=_insightsLifetime;
        if(lifetime is null)return;
        _insightsLifetime=null;
        _quickInsightsEnabled=false;
        lifetime.Cancel();
        foreach(var controller in _insightRequests.Values)controller.Cancel();
        _insightInput?.Writer.TryComplete();
        if(_insightFeed is not null)await _insightFeed;
        if(_insightRenew is not null)await _insightRenew;
        _insightFeed=null;_insightRenew=null;_insightInput=null;
        if(_insightMeeting is { } meeting)
        {
            using var expire=new CancellationTokenSource(TimeSpan.FromSeconds(3));
            try{if(_agent.IsConnected)await _agent.Send(meeting,"session.end",new { },expire.Token);}
            catch(Exception){}
            if(_insightLease is not null&&_cloud is not null)
            {
                try{await _cloud.ReleaseAnalysis(meeting,_analysisOwner,_insightLease.Epoch,expire.Token);}
                catch(Exception){}
            }
        }
        _insightMeeting=null;_insightLease=null;
        lifetime.Dispose();
        HideInsightDraft();
        HideDeep();
        if(!_closing)InsightStatus.Text=status;
    }

    private void FeedInsightEvents(IReadOnlyList<CloudEvent> page)
    {
        var changed=page.Where(e=>e.Kind is "transcript.final" or "transcript.revision").ToArray();
        FeedDeepEvents(page,changed);
        if(_insightDraft is { } proposal)
        {
            if(changed.Any(e=>e.Payload.TryGetProperty("segment_id",out var field) && field.TryGetGuid(out var id) &&
              e.Payload.TryGetProperty("revision",out var revision) && revision.TryGetInt32(out var value) &&
              proposal.Draft.Refs.Any(r=>r.Id==id&&value>r.Revision)))
            {
                HideInsightDraft();
                InsightStatus.Text="建议引用已修订，请等待下一条草稿。";
            }
        }
        if(_insightInput is not null&&changed.Length>0&&!_insightInput.Writer.TryWrite(changed))
            _=StopInsights("收到过多待处理转写，主动建议已停止。");
    }
    private void OnAgentMessage(JsonElement message)
    {
        _=Dispatcher.InvokeAsync(()=>
        {
            if(_insightsLifetime is null||_insightsLifetime.IsCancellationRequested||
              _insightMeeting is not { } meeting||message.GetProperty("session_id").GetString()!=meeting.ToString("D"))return;
            var payload=message.GetProperty("payload");
            var type=message.GetProperty("type").GetString();
            if(type=="analysis.gateway.request"&&payload.GetProperty("taskId").TryGetGuid(out var task)&&
                payload.TryGetProperty("sourceRefs",out var refs)&&refs.Deserialize<QuestionRef[]>(MeetingApi.Json) is { } sources)
                _=AnswerInsightModel(meeting,task,sources,payload.TryGetProperty("kind",out var mode)&&mode.GetString()=="deep"?
                    payload.GetProperty("focus").GetString()??"":null,
                    payload.TryGetProperty("knowledgeKbId",out var kb)&&kb.TryGetGuid(out var selected)?selected:null);
            else if(type=="analysis.gateway.cancel"&&payload.GetProperty("taskId").TryGetGuid(out var cancelled)&&
                _insightRequests.TryGetValue(cancelled,out var pending))pending.Cancel();
            else if(type=="analysis.outcome")
            {
                if(payload.TryGetProperty("kind",out var lane)&&lane.GetString()=="deep")ShowDeepOutcome(message,payload);
                else ShowInsightOutcome(message,payload);
            }
            else if(type=="analysis.queued"&&payload.TryGetProperty("kind",out var queueLane)&&queueLane.GetString()=="deep")
                DeepStatus.Text=payload.GetProperty("taskId").GetString()=="already-published"?"当前材料和重点已分析。":"深度分析已排队。";
            else if(type=="error"&&payload.TryGetProperty("code",out var error)&&error.GetString()=="INSUFFICIENT_TRANSCRIPT")
                DeepStatus.Text="目前没有可用于深度分析的已保存转写。";
        });
    }
    private void OnAgentDisconnected()
    {
        _=Dispatcher.InvokeAsync(()=>
        {
            if(!_closing && !_agent.IsConnected && _recovery?.IsCompleted != false) _recovery = RecoverAgent();
        });
    }
    private async Task AnswerInsightModel(Guid meeting,Guid task,QuestionRef[] sources,string? focus,Guid? knowledgeKbId)
    {
        var lifetime=_insightsLifetime;
        var lease=_insightLease;
        if(lifetime is null||lease is null||_cloud is null||_insightRequests.ContainsKey(task))return;
        using var controller=CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        _insightRequests.Add(task,controller);
        object response;
        try
        {
            if(focus is null) InsightStatus.Text="正在分析新的已保存转写";
            else DeepStatus.Text="正在深度分析";
            if(sources.Length<1||sources.Length>(focus is null?16:24)||!_questionData.HasRefs(sources))
                throw new CloudError(System.Net.HttpStatusCode.Conflict,"INSIGHT_STALE");
            var result=await _cloud.GenerateInsight(meeting,_analysisOwner,lease.Epoch,task,sources,controller.Token,focus,knowledgeKbId);
            response=new {taskId=task,ok=true,text=result.Text,usage=new
              {prompt_tokens=result.Usage.PromptTokens,completion_tokens=result.Usage.CompletionTokens,total_tokens=result.Usage.TotalTokens}};
        }
        catch(OperationCanceledException) when(controller.IsCancellationRequested){return;}
        catch(CloudError e){response=new {taskId=task,ok=false,code=e.Message};}
        catch(Exception){response=new {taskId=task,ok=false,code="MODEL_UNAVAILABLE"};}
        finally{_insightRequests.Remove(task);}
        if(_insightsLifetime!=lifetime||lifetime.IsCancellationRequested)return;
        try{await _agent.Send(meeting,"analysis.gateway.reply",response,lifetime.Token);}
        catch(Exception){_=StopInsights("Agent 连接中断，主动建议已停止。");}
    }
    private void ShowInsightOutcome(JsonElement message,JsonElement payload)
    {
        var state=payload.GetProperty("state").GetString();
        if(state=="SUCCEEDED"&& message.GetProperty("request_id").TryGetGuid(out var taskId)&&payload.TryGetProperty("result",out var value))
        {
            var draft=value.Deserialize<InsightDraft>(MeetingApi.Json);
            if(draft is null||draft.Kind=="none"){
                InsightStatus.Text=_insightDraft.HasValue?"有一条草稿待确认。":"暂时没有需要提醒的事项。";return;
            }
            if(!_questionData.HasRefs(draft.Refs)){InsightStatus.Text="建议引用已变更，草稿未展示。";return;}
            _insightDraft=(taskId,draft);
            InsightDraftBox.Text=draft.Text;
            InsightDraftBox.Visibility=Visibility.Visible;
            InsightStatus.Text="建议草稿 · 待确认保存";
            UpdateInsightControls();
        }
        else if(state=="FAILED"&&!_insightDraft.HasValue)
        {
            var reason=payload.TryGetProperty("code",out var code)?code.GetString():null;
            InsightStatus.Text=reason is "MODEL_GATEWAY_DISABLED" or "BUDGET_NOT_CONFIGURED" or "BUDGET_EXHAUSTED"
                ? "主动建议服务或额度未就绪。" : "本次分析未生成可用建议。";
        }
    }
    private void HideInsightDraft()
    {
        _insightDraft=null;
        InsightDraftBox.Clear();
        InsightDraftBox.Visibility=Visibility.Collapsed;
        UpdateInsightControls();
    }
    private async void SaveInsight(object sender,RoutedEventArgs e)
    {
        if(_insightDraft is not { } proposal||_insightMeeting is not { } meeting||_insightLease is null||
            _insightsLifetime is null||_cloud is null||_insightPublishing)return;
        _insightPublishing=true;UpdateInsightControls();
        try
        {
            var ack=await _cloud.PublishInsight(meeting,_analysisOwner,_insightLease.Epoch,proposal.TaskId,proposal.Draft,_insightsLifetime.Token);
            if(_insightDraft?.TaskId==proposal.TaskId)HideInsightDraft();
            if(_insightMeeting==meeting)InsightStatus.Text=$"建议已保存 · 事件 #{ack.EventSeq}";
        }
        catch(CloudError error) when(error.Status==System.Net.HttpStatusCode.Conflict)
        {
            if(_insightDraft?.TaskId==proposal.TaskId)HideInsightDraft();
            InsightStatus.Text="建议或引用已失效，请重新分析。";
        }
        catch(Exception){if(_insightMeeting==meeting)InsightStatus.Text="未收到保存回执，可以重试。";}
        finally{_insightPublishing=false;UpdateInsightControls();}
    }
}
