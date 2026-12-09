using System.Windows;
using System.Windows.Controls;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private readonly MeetingQuestion _questionData = new();
    private readonly Guid _analysisOwner = Guid.NewGuid();
    private CancellationTokenSource? _questionLifetime;
    private QuestionEvidence[]? _activeEvidence;
    private QuestionRef[]? _displayEvidence;
    private bool _staleQuestion;

    private void UpdateQuestion()
    {
        if (AskButton is null || QuestionBox is null) return;
        UpdateQuestionSkills();
        AskButton.IsEnabled = _open?.Status == "ACTIVE" && !_closing && !_privacyHidden && !_cloudBusy && _lifecycleIntent is null && _syncTask?.IsCompleted == false &&
            _questionLifetime is null && !string.IsNullOrWhiteSpace(QuestionBox.Text) &&
            (QuestionSkillRefs?.SelectedItems.Count??0)<=6 &&
            (_questionData.Snapshot().Length>0 || AskWithKnowledgeBox?.IsChecked == true && SearchLibraryBox?.SelectedItem is KnowledgeLibrary);
    }
    private void QuestionChanged(object sender, TextChangedEventArgs e) => UpdateQuestion();
    private void QuestionKnowledgeChanged(object sender, RoutedEventArgs e) => UpdateQuestion();
    private void SearchLibraryChanged(object sender, SelectionChangedEventArgs e)
    {
        UpdateQuestion();
        UpdateDeepControls();
    }
    private void CancelQuestion(object sender, RoutedEventArgs e) => _questionLifetime?.Cancel();
    private void ClearQuestion()
    {
        _questionLifetime?.Cancel();
        _questionData.Clear(); _activeEvidence=null; _displayEvidence=null;
        ResetQuestionSkills();
        QuestionAnswer.Clear(); QuestionAnswer.Visibility=Visibility.Collapsed;
        QuestionBox.Clear(); QuestionStatus.Text="";
        UpdateQuestion();
    }
    private void ApplyQuestionEvents(IReadOnlyList<CloudEvent> events)
    {
        var changed=events.Select(e => _questionData.Apply(e)).OfType<QuestionEvidence>().ToArray();
        if (_activeEvidence is not null && !_questionData.StillCurrent(_activeEvidence))
        {
            _staleQuestion=true;
            _questionLifetime?.Cancel();
        }
        if (_displayEvidence is not null && changed.Any(e => _displayEvidence.Any(r => e.Id==r.Id && e.Revision!=r.Revision)))
        {
            QuestionStatus.Text="引用已修订，此草稿已过期，请重新提问。";
            QuestionAnswer.Visibility=Visibility.Collapsed;
            _displayEvidence=null;
        }
        UpdateQuestion();
    }
    private async void AskMeeting(object sender, RoutedEventArgs e)
    {
        if (!AskButton.IsEnabled || _cloud is null || _open is null || _questionLifetime is not null) return;
        var api=_cloud;
        var meetingId=_open.MeetingId;
        var library=AskWithKnowledgeBox.IsChecked == true ? SearchLibraryBox.SelectedItem as KnowledgeLibrary : null;
        var skill=QuestionSkillPicker.SelectedItem is QuestionSkill option ?
            new QuestionSkillSelection(option.Id,option.PackageSha256,QuestionSkillRefs.SelectedItems.Cast<string>().ToArray()):null;
        if(library is not null)ClearSearchPreview();
        var snapshot=library is null ? _questionData.Snapshot() : _questionData.Snapshot(12, 6500);
        using var request=CancellationTokenSource.CreateLinkedTokenSource(_cloudLifetime.Token);
        _questionLifetime=request; _activeEvidence=snapshot; _staleQuestion=false; _displayEvidence=null;
        QuestionAnswer.Clear(); QuestionAnswer.Visibility=Visibility.Collapsed;
        QuestionStatus.Text="正在基于已保存的转写分析";
        QuestionBox.IsReadOnly=true;
        CancelQuestionButton.IsEnabled=true;
        UpdateQuestion();
        UpdateInsightControls();
        AnalysisLease? lease=null;
        try
        {
            await StopInsights("已暂停主动建议，优先处理你的问题。");
            var question=QuestionBox.Text.Trim();
            KnowledgeEvidence[] knowledge=[];
            if(library is not null)
            {
                if(question.Length>400){QuestionStatus.Text="知识问答限 400 字。";return;}
                QuestionStatus.Text="正在检索所选知识库";
                var found=await api.SearchKnowledge(library.KbId,question,true,request.Token);
                knowledge=found.Evidence.Where(k=>k.EvidenceToken is not null).Take(3).ToArray();
                if(knowledge.Length==0&&snapshot.Length==0)
                { QuestionStatus.Text="没有可用的转写或授权知识依据。";return; }
            }
            lease=await api.AcquireAnalysis(meetingId,_analysisOwner,request.Token);
            var completion=await api.Analyze(meetingId,_analysisOwner,lease.Epoch,Guid.NewGuid(),
                MeetingQuestion.Prompt(question,snapshot,knowledge.Length>0),request.Token,
                knowledge.Select(x=>x.EvidenceToken!).ToArray(),skill);
            request.Token.ThrowIfCancellationRequested();
            var draft=MeetingQuestion.Parse(completion.Text,snapshot,knowledge);
            if (_open?.MeetingId!=meetingId || !_questionData.StillCurrent(snapshot))
                throw new InvalidOperationException("转写已经更新");
            _displayEvidence=draft.Refs;
            QuestionAnswer.Text=draft.Text+(draft.Refs.Length==0?"":"\n\n引用："+string.Join("、",
                draft.Refs.Select(r=>"#"+snapshot.First(s=>s.Id==r.Id&&s.Revision==r.Revision).EventSeq)))+
                (draft.KnowledgeRefs is { Length:>0 } refs?"\n\n知识来源："+string.Join("；",
                    refs.Select(id=>knowledge.First(k=>k.ChunkId==id).Label)):"");
            if(library is not null)SearchHitsBox.ItemsSource=knowledge;
            QuestionAnswer.Visibility=Visibility.Visible;
            QuestionStatus.Text=$"分析草稿 · {completion.Usage.TotalTokens} tokens";
        }
        catch (OperationCanceledException) when (request.IsCancellationRequested)
        {
            if (_open?.MeetingId==meetingId && !_closing) QuestionStatus.Text=_staleQuestion?"转写已修订，请重新提问。":"分析已取消。";
        }
        catch (CloudError error)
        {
            if (_open?.MeetingId==meetingId && !_closing)
                QuestionStatus.Text=error.Message switch
                {
                    "MODEL_GATEWAY_DISABLED" => "系统尚未开启会议分析。",
                    "BUDGET_NOT_CONFIGURED" or "BUDGET_EXHAUSTED" => "会议分析额度不足或尚未配置。",
                    "MODEL_BUSY" or "LEASE_HELD" => "另一会话正在分析，请稍后重试。",
                    "SKILL_VERSION_CONFLICT" or "SKILL_NOT_FOUND" => "Skill 的授权或版本已变化，请重新读取可用 Skill。",
                    _ => "会议分析暂不可用，请检查服务配置。"
                };
        }
        catch (Exception)
        {
            if (_open?.MeetingId==meetingId && !_closing) QuestionStatus.Text="未收到完整且可核对引用的草稿。";
        }
        finally
        {
            if (lease is not null)
            {
                using var release=new CancellationTokenSource(TimeSpan.FromSeconds(2));
                try { await api.ReleaseAnalysis(meetingId,_analysisOwner,lease.Epoch,release.Token); }
                catch (Exception) { /* The server expires the lease. */ }
            }
            _questionLifetime=null; _activeEvidence=null;
            CancelQuestionButton.IsEnabled=false;
            QuestionBox.IsReadOnly=false;
            UpdateQuestion();
            UpdateInsightControls();
        }
    }

    private void UpdateQuestionSkills()
    {
        if(QuestionSkillPanel is null)return;
        QuestionSkillPanel.Visibility=_cloud?.SkillPackagesAvailable==true&&_open?.Status=="ACTIVE"&&_protected?Visibility.Visible:Visibility.Collapsed;
        QuestionSkillPanel.IsEnabled=!_cloudBusy&&!_privacyHidden&&!_closing&&_questionLifetime is null;
    }
    private void ResetQuestionSkills()
    {
        if(QuestionSkillPicker is null)return;
        QuestionSkillPicker.ItemsSource=null;QuestionSkillPicker.Visibility=Visibility.Collapsed;
        QuestionSkillRefs.ItemsSource=null;QuestionSkillRefs.Visibility=Visibility.Collapsed;
        ClearQuestionSkillButton.Visibility=Visibility.Collapsed;
        QuestionSkillStatus.Text="";
    }
    private async void LoadQuestionSkills(object sender,RoutedEventArgs e)
    {
        if(_open is not { } meeting)return;
        await CloudAction(async (api,ct)=>{
            ResetQuestionSkills();var list=await api.QuestionSkills(meeting.MeetingId,ct);
            QuestionSkillPicker.ItemsSource=list;
            QuestionSkillPicker.Visibility=list.Length>0?Visibility.Visible:Visibility.Collapsed;
            QuestionSkillStatus.Text=list.Length>0?"可选：在提问中使用一个 Skill。":"当前会议暂无可用 Skill。";
        });
    }
    private void QuestionSkillChanged(object sender,SelectionChangedEventArgs e)
    {
        if(QuestionSkillRefs is null)return;
        var item=QuestionSkillPicker.SelectedItem as QuestionSkill;
        QuestionSkillRefs.ItemsSource=item?.References;
        QuestionSkillRefs.UnselectAll();
        QuestionSkillRefs.Visibility=item?.References.Length>0?Visibility.Visible:Visibility.Collapsed;
        ClearQuestionSkillButton.Visibility=item is null?Visibility.Collapsed:Visibility.Visible;
        QuestionSkillStatus.Text=item is null?"":$"{item.Description}。提问时会发送此版本的说明及你选中的参考文件。";
        UpdateQuestion();
    }
    private void QuestionSkillRefsChanged(object sender,SelectionChangedEventArgs e)=>UpdateQuestion();
    private void ClearQuestionSkill(object sender,RoutedEventArgs e)=>QuestionSkillPicker.SelectedIndex=-1;
}
