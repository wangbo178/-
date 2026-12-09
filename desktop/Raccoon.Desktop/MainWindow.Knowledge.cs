using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Windows;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private const int KnowledgeSizeLimit = 50 * 1024 * 1024, KnowledgePartBytes = 8 * 1024 * 1024;
    private CancellationTokenSource? _knowledgeTransfer;
    private (Guid Library, string Name, string Digest, bool Duplicate, Guid Command)? _pendingKnowledge;

    private void UpdateKnowledge() => KnowledgePanel.IsEnabled = !_closing && !_privacyHidden && !_cloudBusy && _cloudUser is not null;

    private async void LoadKnowledgeLibraries(object sender, RoutedEventArgs e) => await KnowledgeAction(async (api, ct) =>
    {
        var selected = (KnowledgeLibrariesBox.SelectedItem as KnowledgeLibrary)?.KbId;
        await ReadManagedKnowledge(api, selected, ct);
        await ReadKnowledgeFiles(api, ct);
    });

    private async void AddKnowledgeLibrary(object sender, RoutedEventArgs e) => await KnowledgeAction(async (api, ct) =>
    {
        var name = KnowledgeName.Text.Trim();
        if (name.Length == 0) throw new InvalidOperationException("请输入知识库名称。");
        var library = await api.CreateKnowledgeLibrary(name, ct);
        await ReadManagedKnowledge(api, library.KbId, ct);
        KnowledgeName.Clear();
        await ReadKnowledgeFiles(api, ct);
    });

    private async void RefreshKnowledgeFiles(object sender, RoutedEventArgs e) => await KnowledgeAction(ReadKnowledgeFiles);
    private async Task ReadKnowledgeFiles(MeetingApi api, CancellationToken ct)
    {
        var previous = (KnowledgeFilesBox.SelectedItem as KnowledgeFile)?.FileId;
        var files = KnowledgeLibrariesBox.SelectedItem is KnowledgeLibrary { Active: true } selected ? await api.KnowledgeFiles(selected.KbId, ct) : [];
        KnowledgeFilesBox.ItemsSource = files;
        KnowledgeFilesBox.SelectedItem = files.FirstOrDefault(f => f.FileId == previous);
        if (KnowledgeLibrariesBox.SelectedItem is KnowledgeLibrary { Active: true } library) await LoadKnowledgeDrafts(api, library.KbId, ct);
    }

    private async void UploadKnowledgeFile(object sender, RoutedEventArgs e) => await UploadKnowledge(false);
    private async void ResumeKnowledgeFile(object sender, RoutedEventArgs e) => await UploadKnowledge(true);
    private async Task UploadKnowledge(bool resume)
    {
        if (KnowledgeLibrariesBox.SelectedItem is not KnowledgeLibrary library) { KnowledgeStatus.Text = "请先选择知识库。"; return; }
        if (KnowledgeConsent.IsChecked != true) { KnowledgeStatus.Text = "请确认将所选文档上传到该知识库。"; return; }
        if (resume && KnowledgeFilesBox.SelectedItem is not KnowledgeFile { State: "CREATED" or "UPLOADING" })
        { KnowledgeStatus.Text = "请选择尚未传完的文件，并填写原文件路径。"; return; }
        var chosen = resume ? (KnowledgeFile)KnowledgeFilesBox.SelectedItem : null;
        var path = KnowledgePath.Text.Trim();
        var duplicate = KnowledgeAllowDuplicate.IsChecked == true;
        await KnowledgeAction(async (api, parent) =>
        {
            using var transfer = CancellationTokenSource.CreateLinkedTokenSource(parent);
            _knowledgeTransfer = transfer;
            var ct = transfer.Token;
            try
            {
                if (!Path.IsPathFullyQualified(path)) throw new InvalidOperationException("请输入本地文档的完整路径。");
                var mime = Path.GetExtension(path).ToLowerInvariant() switch
                {
                    ".txt" => "text/plain",
                    ".md" or ".markdown" => "text/markdown",
                    ".pdf" => "application/pdf",
                    ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    _ => throw new InvalidOperationException("请选择 TXT、Markdown、PDF 或 DOCX 文档。")
                };
                await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, FileOptions.Asynchronous);
                if (stream.Length is < 1 or > KnowledgeSizeLimit) throw new InvalidOperationException("文件长度须在 1 字节到 50 MiB 之间。");
                var size = (int)stream.Length;
                var name = Path.GetFileName(path);
                KnowledgeStatus.Text = "正在计算文件校验值。";
                var digest = Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, ct));
                stream.Position = 0;
                KnowledgeFile receipt;
                if (chosen is not null)
                {
                    if (chosen.Size != size || chosen.Sha256 != digest || chosen.Mime != mime)
                        throw new InvalidOperationException("本地文件与选中的未完成上传不一致。");
                    receipt = await api.RenewKnowledgeUpload(chosen.FileId, ct);
                }
                else
                {
                    if (_pendingKnowledge is not { } request || request.Library != library.KbId || request.Name != name ||
                        request.Digest != digest || request.Duplicate != duplicate)
                        _pendingKnowledge = (library.KbId, name, digest, duplicate, Guid.NewGuid());
                    receipt = await api.CreateUpload(_pendingKnowledge!.Value.Command, library.KbId, name, size, digest, mime, duplicate, ct);
                }
                if (receipt.DuplicateFileId is { } existing)
                {
                    _pendingKnowledge = null;
                    await ReadKnowledgeFiles(api, ct);
                    KnowledgeFilesBox.SelectedItem = (KnowledgeFilesBox.ItemsSource as KnowledgeFile[])?.FirstOrDefault(f => f.FileId == existing);
                    KnowledgeStatus.Text = "同一知识库已有相同内容。若确需再次导入，请勾选允许重复。";
                    return;
                }
                if (receipt.UploadTicket is { } ticket && receipt.FileId != Guid.Empty && receipt.PartBytes == KnowledgePartBytes)
                {
                    var chunk = new byte[KnowledgePartBytes];
                    try
                    {
                        var uploaded = (receipt.UploadedParts ?? []).ToHashSet();
                        var totalParts = (size + KnowledgePartBytes - 1) / KnowledgePartBytes;
                        for (var part = 1; part <= totalParts; part++)
                        {
                            ct.ThrowIfCancellationRequested();
                            var count = Math.Min(KnowledgePartBytes, size - (part - 1) * KnowledgePartBytes);
                            if (uploaded.Contains(part)) { stream.Seek(count, SeekOrigin.Current); continue; }
                            await stream.ReadExactlyAsync(chunk.AsMemory(0, count), ct);
                            KnowledgeStatus.Text = $"正在上传 {part}/{totalParts}。";
                            try { await api.PutKnowledgePart(receipt.FileId, part, ticket, chunk, count, ct); }
                            catch (CloudError error) when (error.Message == "UPLOAD_TICKET_INVALID")
                            {
                                ticket = (await api.RenewKnowledgeUpload(receipt.FileId, ct)).UploadTicket ??
                                    throw new InvalidOperationException("上传已关闭，请刷新检查状态。");
                                await api.PutKnowledgePart(receipt.FileId, part, ticket, chunk, count, ct);
                            }
                        }
                    }
                    finally { CryptographicOperations.ZeroMemory(chunk); }
                    receipt = await api.CompleteKnowledgeUpload(receipt.FileId, ct);
                }
                _pendingKnowledge = null;
                KnowledgeConsent.IsChecked = KnowledgeAllowDuplicate.IsChecked = false;
                KnowledgePath.Clear();
                await ReadKnowledgeFiles(api, ct);
                KnowledgeFilesBox.SelectedItem = (KnowledgeFilesBox.ItemsSource as KnowledgeFile[])?.FirstOrDefault(f => f.FileId == receipt.FileId);
                KnowledgeStatus.Text = KnowledgeFile.LabelFor(receipt.State, receipt.ErrorCode) + "。可刷新状态查看结果。";
            }
            catch (OperationCanceledException) when (!parent.IsCancellationRequested)
            { KnowledgeStatus.Text = "上传已停止；云端确认的分片可续传。"; }
            finally { _knowledgeTransfer = null; }
        });
    }

    private async Task KnowledgeAction(Func<MeetingApi, CancellationToken, Task> action) =>
        await CloudAction(async (api, ct) =>
        {
            try { await action(api, ct); }
            catch (CloudError ex)
            {
                KnowledgeStatus.Text = ex.Status == HttpStatusCode.NotFound ? "服务或记录不可用，请检查部署版本和权限。" : ex.Message switch
                {
                    "KNOWLEDGE_STORAGE_UNAVAILABLE" => "知识库的对象存储身份尚未就绪。",
                    "KNOWLEDGE_STORAGE_QUOTA" => "知识库的文件容量已满。",
                    "PERMISSION_DENIED" => "没有操作该知识库的权限。",
                    "KNOWLEDGE_STATE_CONFLICT" => "状态已变化，请刷新知识库或清理进度。",
                    _ => "请求未完成。刷新状态后可重试。"
                };
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or HttpRequestException or TimeoutException)
            { KnowledgeStatus.Text = "无法读取文件或连接服务。恢复后可继续未完成的上传。"; }
            catch (InvalidOperationException ex) { KnowledgeStatus.Text = ex.Message; }
        });

    private void ClearKnowledge()
    {
        _pendingKnowledge = null;
        _pendingDocumentDraft = null;
        _pendingPublish = null;
        _pendingLifecycle = null;
        _pendingGeneration = null;
        ClearGenerationControls();
        KnowledgeCleanupBox.ItemsSource = null;
        KnowledgeLifecyclePanel.Visibility = Visibility.Collapsed;
        ClearDocumentPreview();
        KnowledgeDraftBox.ItemsSource = null;
        KnowledgeDocumentPanel.Visibility = Visibility.Collapsed;
        KnowledgeLibrariesBox.ItemsSource = KnowledgeFilesBox.ItemsSource = null;
        KnowledgeName.Clear();
        KnowledgePath.Clear();
        KnowledgeConsent.IsChecked = KnowledgeAllowDuplicate.IsChecked = false;
        KnowledgeStatus.Text = "";
    }
}
