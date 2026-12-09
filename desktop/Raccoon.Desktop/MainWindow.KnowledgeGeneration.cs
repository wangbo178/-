using System.Net;
using System.Windows;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private (Guid Library, Guid Release, Guid From, bool Mirror, Guid Command)? _pendingGeneration;
    private Guid? _currentIndexGeneration;

    private void ClearGenerationControls()
    {
        _currentIndexGeneration = null;
        GenerationActions.Visibility = Visibility.Collapsed;
        GenerationRunsBox.ItemsSource = null;
        KnowledgeGenerationStatus.Text = "";
        GenerationReleaseBox.Clear();
        MirrorGenerationBox.IsChecked = false;
    }

    private async void RefreshKnowledgeGenerations(object sender, RoutedEventArgs e) => await KnowledgeAction(async (api, ct) =>
    {
        if (KnowledgeLibrariesBox.SelectedItem is not KnowledgeLibrary library) return;
        await ReadIndexGenerations(api, library, ct);
    });

    private async Task ReadIndexGenerations(MeetingApi api, KnowledgeLibrary library, CancellationToken ct)
    {
        var epoch = _privacyEpoch;
        var focused = (GenerationRunsBox.SelectedItem as GenerationRun)?.Generation;
        GenerationPage page;
        try { page = await api.KnowledgeGenerations(library.KbId, ct); }
        catch (CloudError error) when (error.Status == HttpStatusCode.NotFound)
        {
            if (!_privacyHidden && epoch == _privacyEpoch &&
                (KnowledgeLibrariesBox.SelectedItem as KnowledgeLibrary)?.KbId == library.KbId)
                KnowledgeGenerationStatus.Text = "该库的整库索引管理不可用。";
            return;
        }
        if (_privacyHidden || epoch != _privacyEpoch ||
            (KnowledgeLibrariesBox.SelectedItem as KnowledgeLibrary)?.KbId != library.KbId) return;
        _currentIndexGeneration = page.ActiveGeneration;
        GenerationActions.Visibility = page.ActiveGeneration.HasValue && library.Active ? Visibility.Visible : Visibility.Collapsed;
        GenerationRunsBox.ItemsSource = page.Runs;
        GenerationRunsBox.SelectedItem = page.Runs.FirstOrDefault(x => x.Generation == focused) ?? page.Runs.FirstOrDefault();
        var check = page.Reconciliation?.Status switch
        {
            "OK" => $"最近抽查通过（{page.Reconciliation.Sampled} 份文档）。",
            "DRIFT" => $"抽查发现不一致：{page.Reconciliation.ErrorCode}，可使用整库重建修复。",
            "UNAVAILABLE" => "最近未能完成抽查，后台会重试。",
            _ => "等待抽查结果。"
        };
        KnowledgeGenerationStatus.Text = page.ActiveGeneration is { } id ? $"当前代次：{id:D}\n{check}" : "该库还没有已发布的索引。";
    }

    private async void StartKnowledgeGeneration(object sender, RoutedEventArgs e)
    {
        if (KnowledgeLibrariesBox.SelectedItem is not KnowledgeLibrary { Active: true } library || _currentIndexGeneration is not { } from) return;
        if (!Guid.TryParseExact(GenerationReleaseBox.Text.Trim(), "D", out var release))
        { KnowledgeStatus.Text = "请输入已发布的配置版本 ID。"; return; }
        var mirror = MirrorGenerationBox.IsChecked == true;
        if (!ConfirmIndexOperation("将按目标配置重新生成已发布文档的索引，并使用租户额度。新索引验证通过后可手动切换。继续吗？")) return;
        await KnowledgeAction(async (api, ct) =>
        {
            if (_pendingGeneration is not { } prior || (prior.Library, prior.Release, prior.From, prior.Mirror) != (library.KbId, release, from, mirror))
                _pendingGeneration = (library.KbId, release, from, mirror, Guid.NewGuid());
            await api.StartKnowledgeGeneration(library.KbId, _pendingGeneration.Value.Command, release, from, mirror, ct);
            _pendingGeneration = null;
            KnowledgeStatus.Text = "索引已排队重建。";
            await ReadIndexGenerations(api, library, ct);
        });
    }

    private async void ActivateKnowledgeGeneration(object sender, RoutedEventArgs e) => await ApplyGeneration("activate", "确认切换到选中的新索引？");
    private async void RollbackKnowledgeGeneration(object sender, RoutedEventArgs e) => await ApplyGeneration("rollback", "确认回退到旧索引？");
    private async void CancelKnowledgeGeneration(object sender, RoutedEventArgs e) => await ApplyGeneration("cancel", "取消会清理该次重建的索引，确认取消？");
    private async void RetryKnowledgeGeneration(object sender, RoutedEventArgs e) => await ApplyGeneration("retry", "确认重试失败的任务？重建可能继续使用租户额度。");

    private async Task ApplyGeneration(string action, string message)
    {
        if (KnowledgeLibrariesBox.SelectedItem is not KnowledgeLibrary library || GenerationRunsBox.SelectedItem is not GenerationRun run) return;
        var available = action switch
        {
            "activate" => run.State == "READY", "rollback" => run.RollbackAvailable,
            "cancel" => run.State is "BUILDING" or "READY" or "FAILED", "retry" => run.State == "FAILED", _ => false
        };
        if (!available) { KnowledgeStatus.Text = "此任务当前不支持该操作，请刷新状态。"; return; }
        if (!ConfirmIndexOperation(message)) return;
        await KnowledgeAction(async (api, ct) =>
        {
            await api.ChangeKnowledgeGeneration(library.KbId, run.Generation, action, ct);
            if (action is "activate" or "rollback") ClearSearchPreview();
            KnowledgeStatus.Text = "索引操作已确认。";
            await ReadIndexGenerations(api, library, ct);
        });
    }

    private bool ConfirmIndexOperation(string message) => MessageBox.Show(this, message, "整库索引",
        MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes;
}
