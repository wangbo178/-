using System.Net;
using System.Windows;
using System.Windows.Controls;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private record DraftCommand(Guid Library, Guid File, Guid Document, int Version, string Title, Guid CommandId);
    private DraftCommand? _pendingDocumentDraft;
    private Guid? _previewVersion;
    private int _previewAfter;
    private KnowledgeDraft? _reviewedDraft;
    private (Guid VersionId, bool Retry, Guid CommandId)? _pendingPublish;

    private async Task LoadKnowledgeDrafts(MeetingApi api, Guid library, CancellationToken ct)
    {
        var selected = (KnowledgeDraftBox.SelectedItem as KnowledgeDraft)?.DocumentId;
        try
        {
            var drafts = await api.KnowledgeDrafts(library, ct);
            KnowledgeDocumentPanel.Visibility = Visibility.Visible;
            KnowledgeDraftBox.ItemsSource = drafts;
            KnowledgeDraftBox.SelectedItem = drafts.FirstOrDefault(x => x.DocumentId == selected);
        }
        catch (CloudError error) when (error.Status == HttpStatusCode.NotFound)
        {
            KnowledgeDocumentPanel.Visibility = Visibility.Collapsed;
            KnowledgeDraftBox.ItemsSource = null;
        }
    }

    private async void CreateDocumentDraft(object sender, RoutedEventArgs e) => await CreateDraft(false);
    private async void AddDocumentDraftVersion(object sender, RoutedEventArgs e) => await CreateDraft(true);
    private async Task CreateDraft(bool next)
    {
        if (KnowledgeLibrariesBox.SelectedItem is not KnowledgeLibrary library ||
            KnowledgeFilesBox.SelectedItem is not KnowledgeFile { State:"AVAILABLE" } file)
        { KnowledgeStatus.Text = "请先选中已通过校验的文件。"; return; }
        var current = next ? KnowledgeDraftBox.SelectedItem as KnowledgeDraft : null;
        if (next && current is null) { KnowledgeStatus.Text = "请选择要新增版本的文档。"; return; }
        await KnowledgeAction(async (api, ct) =>
        {
            var title = current?.Title ?? file.Name ?? "知识文档";
            var command = new DraftCommand(library.KbId, file.FileId, current?.DocumentId ?? Guid.Empty,
                current?.Version ?? 0, title, Guid.NewGuid());
            if (_pendingDocumentDraft is not { } old || old with { CommandId = command.CommandId } != command)
                _pendingDocumentDraft = command;
            var cmd = _pendingDocumentDraft.CommandId;
            var created = current is null ? await api.CreateKnowledgeDraft(library.KbId, file.FileId, cmd, title, ct)
                : await api.NextKnowledgeDraft(library.KbId, file.FileId, cmd, current, ct);
            _pendingDocumentDraft = null;
            await LoadKnowledgeDrafts(api, library.KbId, ct);
            KnowledgeDraftBox.SelectedItem = (KnowledgeDraftBox.ItemsSource as KnowledgeDraft[])?.FirstOrDefault(x => x.DocumentId == created.DocumentId);
            KnowledgeStatus.Text = $"第 {created.Version} 版已进入解析队列。草稿不会被会议检索。";
        });
    }

    private void DraftSelectionChanged(object sender, SelectionChangedEventArgs e) => ClearDocumentPreview();
    private async void PreviewDocumentDraft(object sender, RoutedEventArgs e) => await ReadDocumentPreview(false);
    private async void NextDocumentPreviewPage(object sender, RoutedEventArgs e) => await ReadDocumentPreview(true);
    private async Task ReadDocumentPreview(bool next)
    {
        if (KnowledgeDraftBox.SelectedItem is not KnowledgeDraft selected) { KnowledgeStatus.Text = "请选择一份草稿。"; return; }
        await KnowledgeAction(async (api, ct) =>
        {
            var epoch = _privacyEpoch;
            var cursor = next && _previewVersion == selected.VersionId ? _previewAfter : 0;
            ClearDocumentPreview();
            var preview = await api.PreviewKnowledgeDraft(selected.VersionId, cursor, ct);
            if (_privacyHidden || _privacyEpoch != epoch) return;
            KnowledgeStatus.Text = preview.Status;
            var chunks = preview.Chunks ?? [];
            if (chunks.Length == 0) return;
            _previewVersion = selected.VersionId;
            _previewAfter = chunks[^1].Ordinal;
            KnowledgePreviewBox.ItemsSource = chunks;
            NextDraftPageButton.Visibility = _previewAfter < preview.ChunkCount ? Visibility.Visible : Visibility.Collapsed;
            if (_previewAfter == preview.ChunkCount && (cursor == 0 || next) &&
                preview.ParseStatus == "PARSED" && preview.State is "DRAFT" or "INDEX_FAILED" && preview.NormalizedHash is not null)
            {
                _reviewedDraft = preview;
                ApproveDraftPanel.Visibility = Visibility.Visible;
                PublishDraftButton.Content = preview.State == "INDEX_FAILED" ? "重试索引" : "发布并建立索引";
            }
        });
    }

    private async void ApproveDocumentDraft(object sender, RoutedEventArgs e)
    {
        if (_reviewedDraft is not { } draft || ApproveDraftBox.IsChecked != true ||
            (KnowledgeDraftBox.SelectedItem as KnowledgeDraft)?.VersionId != draft.VersionId)
        { KnowledgeStatus.Text = "请先检查草稿片段，并确认将此版本提交索引。"; return; }
        await KnowledgeAction(async (api, ct) =>
        {
            var retry = draft.State == "INDEX_FAILED";
            if (_pendingPublish is not { } old || old.VersionId != draft.VersionId || old.Retry != retry)
                _pendingPublish = (draft.VersionId, retry, Guid.NewGuid());
            try
            {
                var result = await api.PublishKnowledgeDraft(draft, _pendingPublish!.Value.CommandId, retry, ct);
                if (result.VersionId != draft.VersionId) throw new System.IO.InvalidDataException("索引回执与草稿不匹配");
                var library = (KnowledgeLibrariesBox.SelectedItem as KnowledgeLibrary)?.KbId;
                _pendingPublish = null;
                ClearDocumentPreview();
                KnowledgeStatus.Text = result.Status;
                if (library.HasValue) await LoadKnowledgeDrafts(api, library.Value, ct);
            }
            catch (CloudError error) when (error.Message is "INDEX_DISABLED" or "INDEX_PROFILE_CHANGED" or "BUDGET_NOT_CONFIGURED" or "BUDGET_EXHAUSTED" or "INDEX_VERSION_CONFLICT")
            {
                KnowledgeStatus.Text = error.Message switch
                {
                    "INDEX_DISABLED" => "系统尚未启用知识索引。",
                    "INDEX_PROFILE_CHANGED" => "索引配置已经变更，请联系管理员。",
                    "INDEX_VERSION_CONFLICT" => "版本已变化，请刷新并重新预览。",
                    _ => "租户额度尚未配置或余额不足。"
                };
            }
        });
    }

    private async void RefreshDocumentIndex(object sender, RoutedEventArgs e) => await KnowledgeAction(async (api, ct) =>
    {
        if (KnowledgeDraftBox.SelectedItem is not KnowledgeDraft draft) { KnowledgeStatus.Text = "请选择文档。"; return; }
        var result = await api.KnowledgeIndexStatus(draft.VersionId, ct);
        KnowledgeStatus.Text = result.Status;
        if (KnowledgeLibrariesBox.SelectedItem is KnowledgeLibrary library) await LoadKnowledgeDrafts(api, library.KbId, ct);
    });

    private void ClearDocumentPreview()
    {
        if (KnowledgePreviewBox is null) return;
        _previewAfter = 0;
        _previewVersion = null;
        KnowledgePreviewBox.ItemsSource = null;
        NextDraftPageButton.Visibility = Visibility.Collapsed;
        _reviewedDraft = null;
        ApproveDraftBox.IsChecked = false;
        ApproveDraftPanel.Visibility = Visibility.Collapsed;
    }
}
