using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private sealed record ReviewRow(Guid InsightId,string Version,int Index,InsightItem Item)
    {
        public string Label => (Item.Kind=="decision"?"决策：":"行动项：")+Item.Text;
    }
    private (Guid TaskId,InsightDraft Draft)? _deepDraft;
    private sealed record SavedKnowledge(Guid Id,string Version)
    {
        public string Label => $"#{Version} · 知识库深度分析";
    }
    private readonly List<SavedKnowledge> _savedKnowledge=[];
    private (Guid Meeting, Guid Task)? _protectedPreview;
    private QuestionRef[] _protectedTranscriptRefs=[];
    private CancellationTokenSource? _knowledgeWatch;
    private bool _openingKnowledge;
    private readonly Dictionary<(Guid,int),ReviewRow> _reviewItems=[];
    private sealed record ConfirmedRow(Guid Id,string Label,QuestionRef[] Refs);
    private readonly Queue<ConfirmedRow> _confirmedItems = new();
    private readonly Dictionary<Guid,int> _latestConfirmationSources = new();
    private (ReviewRow Row,ConfirmInsightItem Command)? _reviewRetry;
    private bool _refreshingReview;
    private bool _savingDeep;
    private bool _confirmingItem;

    private void UpdateDeepControls()
    {
        if(RequestDeepButton is null||DeepFocusBox is null)return;
        RequestDeepButton.IsEnabled=CanStartAnalysis()&&_insightToggle.CurrentCount==1&&
            !string.IsNullOrWhiteSpace(DeepFocusBox.Text)&&_questionData.Snapshot().Length>0&&
            (DeepKnowledgeBox?.IsChecked!=true||SearchLibraryBox.SelectedItem is KnowledgeLibrary);
        SaveDeepButton.IsEnabled=!_closing&&!_cloudBusy&&_lifecycleIntent is null&&!_savingDeep&&_deepDraft.HasValue&&_insightLease is not null;
        UpdateReviewControls();
    }
    private void DeepFocusChanged(object sender,TextChangedEventArgs e)=>UpdateDeepControls();
    private void DeepKnowledgeChanged(object sender,RoutedEventArgs e)=>UpdateDeepControls();
    private async void RequestDeep(object sender,RoutedEventArgs e)
    {
        if(!RequestDeepButton.IsEnabled)return;
        var focus=DeepFocusBox.Text.Trim();
        var knowledgeKbId=DeepKnowledgeBox.IsChecked==true?(SearchLibraryBox.SelectedItem as KnowledgeLibrary)?.KbId:null;
        if(!await EnsureAnalysis(false)||_insightMeeting is not { } meeting||_insightsLifetime is not { } life)return;
        try{await _agent.Send(meeting,"analysis.deep",new {focus,knowledgeKbId},life.Token);}
        catch(Exception){if(!life.IsCancellationRequested)DeepStatus.Text="未能提交深度分析。";}
    }
    private void ShowDeepOutcome(JsonElement message,JsonElement payload)
    {
        if(payload.GetProperty("state").GetString()=="SUCCEEDED"&&message.GetProperty("request_id").TryGetGuid(out var taskId)&&
            payload.TryGetProperty("result",out var value)&&value.Deserialize<InsightDraft>(MeetingApi.Json) is {Kind:"deep",Items:not null} draft&&
            _questionData.HasRefs(draft.AllRefs()))
        {
            HideDeep();
            if(draft.KnowledgeRefs is not null&&_insightMeeting is { } meeting)
            {
                DeepStatus.Text="正在核对知识依据。";
                WatchProtectedKnowledge(meeting,taskId,draft.AllRefs());
                _=DisplayProtectedDeepDraft(meeting,taskId,draft);
            }
            else if(draft.KnowledgeRefs is null)RenderDeepDraft(taskId,draft);
        }
        else
        {
            var code=payload.TryGetProperty("code",out var c)?c.GetString():null;
            DeepStatus.Text=code is "BUDGET_EXHAUSTED" or "BUDGET_NOT_CONFIGURED"?"深度分析额度不可用。":
                code is "EVIDENCE_STALE" or "MODEL_KNOWLEDGE_UNAVAILABLE"?"所选知识库或引用已不可用，请重新选择。":
                payload.GetProperty("state").GetString() switch
                {
                    "SUPERSEDED" => "旧分析已由更新的任务或转写替代。",
                    "EXPIRED" => "深度分析超时。",
                    _ => "未收到完整且可核对的深度分析。"
                };
        }
    }
    private void HideDeep()
    {
        ClearProtectedKnowledge();
        _deepDraft=null;
        DeepDraftBox.Clear();DeepDraftBox.Visibility=Visibility.Collapsed;
        DeepStatus.Text="";
        UpdateDeepControls();
    }
    private void RenderDeepDraft(Guid taskId,InsightDraft draft)
    {
        _deepDraft=(taskId,draft);
        var items=draft.Items??[];
        DeepDraftBox.Text=draft.Text+(items.Length==0?"":"\n\n候选事项：\n"+
            string.Join("\n",items.Select(i=>(i.Kind=="decision"?"决策：":"行动项：")+i.Text)));
        DeepDraftBox.Visibility=Visibility.Visible;
        DeepStatus.Text=draft.KnowledgeRefs is null?"深度分析草稿 · 依据会议转写。":"深度分析草稿 · 包含知识库背景。";
        UpdateDeepControls();
    }
    private async Task DisplayProtectedDeepDraft(Guid meeting,Guid task,InsightDraft draft)
    {
        if(_cloud is null||_knowledgeWatch is not { } life)return;
        try
        {
            var context=await _cloud.KnowledgeInsight(meeting,task,life.Token);
            if(_protectedPreview!=(meeting,task)||_privacyHidden||!ReferenceEquals(_knowledgeWatch,life))return;
            if(!_questionData.HasRefs(draft.AllRefs())){RejectProtectedKnowledge(meeting,task,life);return;}
            RenderDeepDraft(task,draft);
            DeepKnowledgeSources.Text=SourceLabels(context.Sources.Where(x=>draft.KnowledgeRefs!.Contains(x.ChunkId)));
        }
        catch(OperationCanceledException) when(life.IsCancellationRequested){}
        catch(Exception){RejectProtectedKnowledge(meeting,task,life);}
    }
    private static string SourceLabels(IEnumerable<KnowledgeEvidence> sources)
    {
        var labels=sources.Select(x=>x.Label).Distinct().ToArray();
        return labels.Length==0?"此分析没有标注知识引用。":"知识依据：\n"+string.Join("\n",labels);
    }
    private void WatchProtectedKnowledge(Guid meeting,Guid task,IEnumerable<QuestionRef> refs)
    {
        _knowledgeWatch?.Cancel();
        _knowledgeWatch=new CancellationTokenSource();
        _protectedPreview=(meeting,task);
        _protectedTranscriptRefs=refs.ToArray();
        _=WatchProtectedKnowledge(meeting,task,_knowledgeWatch);
    }
    private async Task WatchProtectedKnowledge(Guid meeting,Guid task,CancellationTokenSource life)
    {
        try
        {
            using var timer=new PeriodicTimer(TimeSpan.FromSeconds(3));
            while(await timer.WaitForNextTickAsync(life.Token))
            {
                if(_cloud is not { } api)break;
                await api.CheckKnowledgeInsight(meeting,task,life.Token);
            }
        }
        catch(OperationCanceledException) when(life.IsCancellationRequested){}
        catch(Exception){RejectProtectedKnowledge(meeting,task,life);}
        finally{life.Dispose();}
    }
    private void RejectProtectedKnowledge(Guid meeting,Guid task,CancellationTokenSource life)
    {
        if(!ReferenceEquals(_knowledgeWatch,life)||_protectedPreview!=(meeting,task))return;
        HideDeep();DeepStatus.Text="知识依据已失效或暂时无法核对，请重新打开或分析。";
    }
    private void ClearProtectedKnowledge()
    {
        var preview=_protectedPreview;
        _protectedPreview=null;
        _protectedTranscriptRefs=[];
        var watch=_knowledgeWatch;
        _knowledgeWatch=null;
        watch?.Cancel();
        if(DeepKnowledgeSources is not null)DeepKnowledgeSources.Text="";
        if(preview is not { } old)return;
        foreach(var key in _reviewItems.Keys.Where(x=>x.Item1==old.Task).ToArray())_reviewItems.Remove(key);
        if(_reviewRetry?.Row.InsightId==old.Task)_reviewRetry=null;
        RefreshReview();
    }
    private async void OpenSavedKnowledge(object sender,RoutedEventArgs e)
    {
        if(_openingKnowledge||_privacyHidden||_cloud is not { } api||_open is not { } meeting||
           SavedKnowledgeBox.SelectedItem is not SavedKnowledge selected)return;
        var epoch=_privacyEpoch;
        _openingKnowledge=true;
        try
        {
            var view=await api.KnowledgeInsight(meeting.MeetingId,selected.Id,_cloudLifetime.Token);
            if(_privacyHidden||epoch!=_privacyEpoch||_open?.MeetingId!=meeting.MeetingId)return;
            if(view.Draft is not {Kind:"deep",Items:not null} draft)return;
            HideDeep();
            WatchProtectedKnowledge(meeting.MeetingId,selected.Id,draft.AllRefs());
            DeepDraftBox.Text=draft.Text;
            DeepDraftBox.Visibility=Visibility.Visible;
            DeepKnowledgeSources.Text=SourceLabels(view.Sources);
            var confirmed=(view.Confirmed??[]).ToDictionary(x=>x.ItemIndex);
            if(confirmed.Count>0)
                DeepDraftBox.Text+="\n\n已确认事项：\n"+string.Join("\n",confirmed.Values.Select(x=>x.Text));
            for(var i=0;i<draft.Items.Length;i++)
                if(!confirmed.ContainsKey(i))_reviewItems[(selected.Id,i)]=new ReviewRow(selected.Id,selected.Version,i,draft.Items[i]);
            RefreshReview();
            DeepStatus.Text="已核对来源权限。";
        }
        catch(Exception)
        {
            if(!_privacyHidden&&epoch==_privacyEpoch&&_open?.MeetingId==meeting.MeetingId)
            {HideDeep();DeepStatus.Text="无法打开：知识来源或权限可能已变化。";}
        }
        finally{_openingKnowledge=false;}
    }
    private async void SaveDeep(object sender,RoutedEventArgs e)
    {
        if(!SaveDeepButton.IsEnabled||_deepDraft is not { } result||_cloud is null||_insightMeeting is not { } meeting||
            _insightLease is not { } lease||_insightsLifetime is not { } life)return;
        _savingDeep=true;UpdateDeepControls();
        try
        {
            var ack=await _cloud.PublishInsight(meeting,_analysisOwner,lease.Epoch,result.TaskId,result.Draft,life.Token);
            if(_deepDraft?.TaskId==result.TaskId)HideDeep();
            if(ReferenceEquals(life,_insightsLifetime))DeepStatus.Text=$"分析已保存 · 事件 #{ack.EventSeq}。候选事项还需逐项确认。";
        }
        catch(CloudError e2) when(e2.Status==System.Net.HttpStatusCode.Conflict)
        {
            if(_deepDraft?.TaskId==result.TaskId)HideDeep();
            if(ReferenceEquals(life,_insightsLifetime))DeepStatus.Text="分析来源或租约已经更新，请重新分析。";
        }
        catch(Exception){if(ReferenceEquals(life,_insightsLifetime))DeepStatus.Text="未收到保存回执，可重试。";}
        finally{_savingDeep=false;UpdateDeepControls();}
    }
    private void FeedDeepEvents(IReadOnlyList<CloudEvent> page,IReadOnlyList<CloudEvent> changed)
    {
        bool Stale(IEnumerable<QuestionRef> refs) => changed.Any(e=>e.Payload.TryGetProperty("segment_id",out var id)&&id.TryGetGuid(out var parsed)&&
            e.Payload.TryGetProperty("revision",out var revision)&&revision.TryGetInt32(out var ver)&&refs.Any(r=>r.Id==parsed&&r.Revision<ver));
        if(_deepDraft is { } result&&Stale(result.Draft.AllRefs())){HideDeep();DeepStatus.Text="深度分析引用已变化，请重新分析。";}
        else if(_protectedPreview is not null&&Stale(_protectedTranscriptRefs)){HideDeep();DeepStatus.Text="深度分析引用已变化，请重新分析。";}
        var refresh=false;
        foreach(var e in page)
        {
            if(e.Kind is "transcript.final" or "transcript.revision"&&e.Payload.TryGetProperty("segment_id",out var seg)&&
               seg.TryGetGuid(out var segmentId)&&e.Payload.TryGetProperty("revision",out var rev)&&rev.TryGetInt32(out var version))
            {
                _latestConfirmationSources[segmentId]=Math.Max(version,_latestConfirmationSources.GetValueOrDefault(segmentId));
                if(_latestConfirmationSources.Count>4000)_latestConfirmationSources.Remove(_latestConfirmationSources.Keys.First());
            }
            if(e.Kind=="insight.knowledge_saved")
            {
                if(_savedKnowledge.All(x=>x.Id!=e.EventId))
                {
                    _savedKnowledge.Add(new SavedKnowledge(e.EventId,e.EventSeq));
                    if(_savedKnowledge.Count>100)_savedKnowledge.RemoveAt(0);
                    var selected=SavedKnowledgeBox.SelectedItem as SavedKnowledge;
                    SavedKnowledgeBox.ItemsSource=_savedKnowledge.AsEnumerable().Reverse().ToArray();
                    SavedKnowledgeBox.SelectedItem=_savedKnowledge.FirstOrDefault(x=>x.Id==selected?.Id)??_savedKnowledge.LastOrDefault();
                }
            }
            else if(e.Kind=="insight.published"&&e.Payload.Deserialize<InsightDraft>(MeetingApi.Json) is {Kind:"deep",Items:not null} draft)
            {
                for(var i=0;i<draft.Items.Length;i++)_reviewItems[(e.EventId,i)]=new ReviewRow(e.EventId,e.EventSeq,i,draft.Items[i]);
                refresh=true;
            }
            else if(e.Kind is "decision.confirmed" or "action.confirmed" or "decision.knowledge_confirmed" or "action.knowledge_confirmed"&&
                e.Payload.TryGetProperty("insightId",out var identify)&&
                identify.TryGetGuid(out var id)&&e.Payload.TryGetProperty("itemIndex",out var index)&&index.TryGetInt32(out var i))
            {
                refresh|=_reviewItems.Remove((id,i));
                if(e.Kind is "decision.confirmed" or "action.confirmed")RememberConfirmation(e);
                if(_reviewRetry is { } retry&&retry.Row.InsightId==id&&retry.Row.Index==i)
                {
                    _reviewRetry=null;
                    ReviewStatus.Text=$"已从云端确认 · 事件 #{e.EventSeq}";
                    refresh=true;
                }
            }
        }
        foreach(var entry in _reviewItems.Where(pair=>Stale(pair.Value.Item.Refs)).ToArray())
        {
            if(_reviewRetry?.Row!=entry.Value){_reviewItems.Remove(entry.Key);refresh=true;}
        }
        while(_reviewItems.Count>300){_reviewItems.Remove(_reviewItems.Keys.First());refresh=true;}
        if(refresh)RefreshReview();
    }
    private void RememberConfirmation(CloudEvent e)
    {
        var p=e.Payload;
        if(!p.TryGetProperty("text",out var text)||text.ValueKind!=JsonValueKind.String||
            !p.TryGetProperty("refs",out var references))return;
        var refs=references.Deserialize<QuestionRef[]>(MeetingApi.Json)??[];
        var type=e.Kind=="decision.confirmed"?"已确认决策":"已确认行动项";
        var label=$"#{e.EventSeq} · {type}：{text.GetString()}";
        if(p.TryGetProperty("ownerText",out var owner)&&owner.ValueKind==JsonValueKind.String)label+=" · "+owner.GetString();
        if(p.TryGetProperty("dueText",out var due)&&due.ValueKind==JsonValueKind.String)label+=" · "+due.GetString();
        _confirmedItems.Enqueue(new ConfirmedRow(e.EventId,label,refs));
        if(_confirmedItems.Count>100)_confirmedItems.Dequeue();
    }
    private string ConfirmationLabel(CloudEvent e)
    {
        var record=_confirmedItems.FirstOrDefault(r=>r.Id==e.EventId);
        return record is null?$"#{e.EventSeq} · 已确认事项":ConfirmLabel(record);
    }
    private string ConfirmLabel(ConfirmedRow row) => row.Label+(row.Refs.Any(r=>_latestConfirmationSources.GetValueOrDefault(r.Id)>r.Revision)
        ?" · 来源已修订":"");
    private void UpdateConfirmedLabels()
    {
        foreach(var record in _confirmedItems)
        {
            var label=ConfirmLabel(record);
            if(label==record.Label)continue;
            var index=CloudEvents.Items.IndexOf(record.Label);
            if(index>=0)CloudEvents.Items[index]=label;
        }
    }
    private void RefreshReview()
    {
        var selected=ReviewItemsBox.SelectedItem as ReviewRow;
        _refreshingReview=true;
        ReviewItemsBox.ItemsSource=_reviewItems.Values.Reverse().ToArray();
        ReviewItemsBox.SelectedItem=selected is not null&&_reviewItems.ContainsKey((selected.InsightId,selected.Index))?selected:null;
        _refreshingReview=false;
        if(ReviewItemsBox.SelectedItem is null)FillReview(null);
        UpdateReviewControls();
    }
    private void ClearReview()
    {
        ClearProtectedKnowledge();
        _savedKnowledge.Clear();
        SavedKnowledgeBox.ItemsSource=null;
        DeepKnowledgeBox.IsChecked=false;
        _reviewItems.Clear();_confirmedItems.Clear();_latestConfirmationSources.Clear();_reviewRetry=null;RefreshReview();ReviewStatus.Text="";
    }
    private void ReviewItemChanged(object sender,SelectionChangedEventArgs e)
    {
        if(!_refreshingReview&&ReviewText is not null)
        {
            FillReview(ReviewItemsBox.SelectedItem as ReviewRow);
            UpdateReviewControls();
        }
    }
    private void FillReview(ReviewRow? row)
    {
        ReviewText.Text=row?.Item.Text??"";
        ReviewOwner.Text=row?.Item.OwnerText??"";
        ReviewDue.Text=row?.Item.DueText??"";
        ReviewActionFields.Visibility=row?.Item.Kind=="action"?Visibility.Visible:Visibility.Collapsed;
        ReviewOrigin.Text=row is null?"":$"来自已保存分析 #{row.Version}"+
            (row.Item.Alternatives is {Length:>0} options?" · 备选："+string.Join("、",options):"");
    }
    private void UpdateReviewControls()
    {
        if(ConfirmItemButton is null)return;
        var row=ReviewItemsBox.SelectedItem as ReviewRow;
        var active=!_closing&&!_cloudBusy&&_lifecycleIntent is null&&_open?.Status is "ACTIVE" or "PAUSED" &&
            !_confirmingItem&&_syncTask?.IsCompleted==false;
        UpdateLifecycle();
        ReviewItemsBox.IsEnabled=active&&_reviewRetry is null;
        var canEdit=active&&row is not null&&_reviewRetry is null;
        ReviewText.IsEnabled=ReviewOwner.IsEnabled=ReviewDue.IsEnabled=canEdit;
        ConfirmItemButton.IsEnabled=active&&(row is not null||_reviewRetry is not null);
        ConfirmItemButton.Content=_reviewRetry is null?"确认所选事项":"重试确认";
    }
    private async void ConfirmReviewItem(object sender,RoutedEventArgs e)
    {
        if(!ConfirmItemButton.IsEnabled||_cloud is null||_open is not { } meeting)return;
        if(_reviewRetry is null)
        {
            if(ReviewItemsBox.SelectedItem is not ReviewRow row||string.IsNullOrWhiteSpace(ReviewText.Text))return;
            _reviewRetry=(row,new ConfirmInsightItem(Guid.NewGuid(),row.InsightId,row.Version,"0",row.Index,ReviewText.Text.Trim(),
                ReviewOwner.Text,ReviewDue.Text));
        }
        var (selected,command)=_reviewRetry.Value;
        _confirmingItem=true;UpdateReviewControls();
        try
        {
            var ack=await _cloud.ConfirmItem(meeting.MeetingId,selected.Item.Kind,command,_cloudLifetime.Token);
            if(_open?.MeetingId!=meeting.MeetingId)return;
            _reviewItems.Remove((selected.InsightId,selected.Index));_reviewRetry=null;RefreshReview();
            ReviewStatus.Text=$"已确认 · 事件 #{ack.EventSeq}";
        }
        catch(CloudError error) when(!error.Retryable)
        {
            if(_open?.MeetingId!=meeting.MeetingId)return;
            _reviewRetry=null;
            if(error.Message is "INSIGHT_STALE" or "ITEM_ALREADY_CONFIRMED"){_reviewItems.Remove((selected.InsightId,selected.Index));RefreshReview();}
            ReviewStatus.Text=error.Message=="ITEM_ALREADY_CONFIRMED"?"该事项已确认。":"本次确认未保存，来源或权限可能已变化。";
        }
        catch(Exception){if(_open?.MeetingId==meeting.MeetingId)ReviewStatus.Text="未收到回执，可以用同一命令重试。";}
        finally{_confirmingItem=false;UpdateReviewControls();}
    }
}
