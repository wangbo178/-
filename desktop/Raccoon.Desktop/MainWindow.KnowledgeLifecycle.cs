using System.Globalization;
using System.Net;
using System.Windows;
using System.Windows.Controls;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private (Guid Resource, string Action, string Version, Guid Command)? _pendingLifecycle;

    private async Task ReadManagedKnowledge(MeetingApi api, Guid? selection, CancellationToken ct)
    {
        var epoch = _privacyEpoch;
        KnowledgeLibrary[] libraries;
        var managed = true;
        try
        {
            libraries = await api.ManagedKnowledgeLibraries(ct);
        }
        catch (CloudError error) when (error.Status == HttpStatusCode.NotFound)
        {
            libraries = await api.KnowledgeLibraries(ct);
            managed = false;
        }
        if (_privacyHidden || epoch != _privacyEpoch) return;
        KnowledgeLifecyclePanel.Visibility = DeleteKnowledgeDocumentButton.Visibility = managed ? Visibility.Visible : Visibility.Collapsed;
        if (!managed)
        {
            KnowledgeCleanupBox.ItemsSource = null;
        }
        KnowledgeLibrariesBox.ItemsSource = libraries;
        KnowledgeLibrariesBox.SelectedItem = libraries.FirstOrDefault(x => x.KbId == selection) ?? libraries.FirstOrDefault();
    }

    private void ManagedKnowledgeSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        var selected = KnowledgeLibrariesBox.SelectedItem as KnowledgeLibrary;
        ActiveKnowledgePanel.Visibility = selected?.Active == true ? Visibility.Visible : Visibility.Collapsed;
        DisableKnowledgeButton.IsEnabled = selected is { State: "ACTIVE", RowVersion: not null };
        ResumeKnowledgeButton.IsEnabled = selected is { State: "DISABLED", RowVersion: not null };
        DeleteKnowledgeButton.IsEnabled = DisableKnowledgeButton.IsEnabled || ResumeKnowledgeButton.IsEnabled;
        KnowledgeFilesBox.ItemsSource = KnowledgeDraftBox.ItemsSource = null;
        KnowledgeDocumentPanel.Visibility = Visibility.Collapsed;
        ClearGenerationControls();
        ClearDocumentPreview();
    }

    private async void DisableKnowledgeLibrary(object sender, RoutedEventArgs e) => await ChangeLibrary("disable");
    private async void ResumeKnowledgeLibrary(object sender, RoutedEventArgs e) => await ChangeLibrary("resume");
    private async void DeleteKnowledgeLibrary(object sender, RoutedEventArgs e) => await ChangeLibrary("delete");

    private async Task ChangeLibrary(string action)
    {
        if (KnowledgeLibrariesBox.SelectedItem is not KnowledgeLibrary { RowVersion: { } version } library) return;
        if (action == "delete" && !ConfirmKnowledgeDeletion($"知识库「{library.Name}」及其全部文档和源文件")) return;
        await ChangeKnowledge("libraries", library.KbId, library.KbId, action, version);
    }

    private async void DeleteKnowledgeDocument(object sender, RoutedEventArgs e)
    {
        if (KnowledgeLibrariesBox.SelectedItem is not KnowledgeLibrary { RowVersion: not null } library ||
            KnowledgeDraftBox.SelectedItem is not KnowledgeDraft draft)
        {
            KnowledgeStatus.Text = "请选择要删除的文档。";
            return;
        }
        if (!ConfirmKnowledgeDeletion($"文档「{draft.Title}」的全部版本")) return;
        await ChangeKnowledge("documents", library.KbId, draft.DocumentId, "delete", draft.Version.ToString(CultureInfo.InvariantCulture));
    }

    private bool ConfirmKnowledgeDeletion(string description) => MessageBox.Show(this,
        $"将永久删除{description}。访问会立即停止，后台随后清理数据。确定继续？",
        "确认删除", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) == MessageBoxResult.Yes;

    private async Task ChangeKnowledge(string kind, Guid kb, Guid id, string action, string version) => await KnowledgeAction(async (api, ct) =>
    {
        if (_pendingLifecycle is not { } old || (old.Resource, old.Action, old.Version) != (id, action, version))
            _pendingLifecycle = (id, action, version, Guid.NewGuid());
        var result = await api.MutateKnowledge(kind, id, action, version, _pendingLifecycle.Value.Command, ct);
        _pendingLifecycle = null;
        if (_privacyHidden) return;
        ClearDocumentPreview();
        ClearSearchPreview();
        if (kind == "libraries" && action != "resume") SearchLibraryBox.ItemsSource = null;
        KnowledgeStatus.Text = result.State switch
        {
            "DISABLED" => "知识库已停用；已有引用已失效。",
            "ACTIVE" => "知识库已重新启用。可刷新可检索知识库。",
            _ => "访问已停止。请在清理进度中查看结果。"
        };
        await ReadManagedKnowledge(api, kb, ct);
        await ReadKnowledgeFiles(api, ct);
        await ReadKnowledgeCleanup(api, ct);
    });

    private async void RefreshKnowledgeCleanup(object sender, RoutedEventArgs e) => await KnowledgeAction(ReadKnowledgeCleanup);
    private async Task ReadKnowledgeCleanup(MeetingApi api, CancellationToken ct)
    {
        var epoch = _privacyEpoch;
        var selected = (KnowledgeCleanupBox.SelectedItem as KnowledgeCleanup)?.CleanupId;
        var jobs = await api.KnowledgeCleanupJobs(ct);
        if (_privacyHidden || _privacyEpoch != epoch) return;
        KnowledgeCleanupBox.ItemsSource = jobs;
        KnowledgeCleanupBox.SelectedItem = jobs.FirstOrDefault(j => j.CleanupId == selected);
    }

    private async void RetryKnowledgeCleanup(object sender, RoutedEventArgs e)
    {
        if (KnowledgeCleanupBox.SelectedItem is not KnowledgeCleanup { Status: "FAILED" } job)
        {
            KnowledgeStatus.Text = "请选择一条失败的清理记录。";
            return;
        }
        await KnowledgeAction(async (api, ct) =>
        {
            await api.RetryKnowledgeCleanup(job.CleanupId, ct);
            await ReadKnowledgeCleanup(api, ct);
            KnowledgeStatus.Text = "已重新排队清理。";
        });
    }
}
