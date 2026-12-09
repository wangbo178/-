using System.Windows;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private void UpdateKnowledgeSearch()
    {
        if (KnowledgeSearchPanel is not null)
            KnowledgeSearchPanel.IsEnabled = !_closing && !_privacyHidden && !_cloudBusy && _cloudUser is not null;
    }
    private async void LoadSearchLibraries(object sender, RoutedEventArgs e) => await KnowledgeSearchAction(async (api, ct) =>
    {
        var old = (SearchLibraryBox.SelectedItem as KnowledgeLibrary)?.KbId;
        var choices = await api.SearchableLibraries(ct);
        SearchLibraryBox.ItemsSource = choices;
        SearchLibraryBox.SelectedItem = choices.FirstOrDefault(x => x.KbId == old) ?? choices.FirstOrDefault();
        SearchStatus.Text = choices.Length == 0 ? "暂无可检索的知识库。" : "请选择已发布的知识库。";
        UpdateQuestion();
    });
    private async void SearchKnowledgeClick(object sender, RoutedEventArgs e) => await KnowledgeSearchAction(async (api, ct) =>
    {
        if (SearchLibraryBox.SelectedItem is not KnowledgeLibrary lib || string.IsNullOrWhiteSpace(SearchQueryBox.Text))
        { SearchStatus.Text = "请选择知识库并填写检索词。"; return; }
        var epoch = _privacyEpoch;
        ClearSearchPreview();
        var result = await api.SearchKnowledge(lib.KbId, SearchQueryBox.Text.Trim(), ExactWordsBox.IsChecked != true, ct);
        if (_privacyHidden || epoch != _privacyEpoch) return;
        SearchHitsBox.ItemsSource = result.Evidence;
        SearchStatus.Text = result.Evidence.Length == 0 ? "没有可用的知识片段。" :
            result.MissingStages.Length != 0 ? "已有部分结果；某些检索阶段暂不可用。" :
            result.RerankApplied ? "已按相关性重排。" :
            result.KeywordMode=="fulltext_ngram" ? "全文检索完成。" : "精确词项检索完成。";
    });
    private async void OpenKnowledgeSourceClick(object sender, RoutedEventArgs e) => await KnowledgeSearchAction(async (api, ct) =>
    {
        SearchSource.Text = "";
        if (SearchHitsBox.SelectedItem is not KnowledgeEvidence { EvidenceToken: { } token })
        { SearchStatus.Text = "请选择一个检索结果。"; return; }
        var epoch = _privacyEpoch;
        var source = await api.OpenKnowledgeSource(token, ct);
        if (_privacyHidden || epoch != _privacyEpoch) return;
        SearchSource.Text = source.Label + "\n\n" + source.Text;
    });
    private async Task KnowledgeSearchAction(Func<MeetingApi, CancellationToken, Task> action) =>
        await CloudAction(async (api, ct) =>
        {
            try { await action(api, ct); }
            catch (CloudError error) { SearchStatus.Text = error.Message == "EVIDENCE_STALE"
                ? "来源版本或权限已变化，请重新检索。" : "检索暂不可用，请检查账号权限和服务是否已启用。"; }
        });
    private void ClearSearchPreview()
    {
        SearchHitsBox.ItemsSource = null;
        SearchSource.Text = "";
    }
}
