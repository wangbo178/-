namespace Raccoon.Desktop;

internal sealed record KnowledgeLibrary(Guid KbId, string Name, string? State = null, string? RowVersion = null)
{
    public string Label => State switch { "DISABLED" => $"{Name}（已停用）", "DELETING" => $"{Name}（正在清理）", _ => Name };
    public bool Active => State is null or "ACTIVE";
}
internal sealed record KnowledgeLibraryPage(KnowledgeLibrary[] Libraries);
internal sealed record KnowledgeMutation(Guid ResourceId, string State, string RowVersion, Guid? CleanupId);
internal sealed record GenerationPage(Guid? ActiveGeneration, GenerationRun[] Runs, GenerationCheck? Reconciliation);
internal sealed record GenerationCheck(string Status, string? ErrorCode, Guid? DocumentId, int Sampled, string? CheckedAt);
internal sealed record GenerationRun(Guid Generation, string State, string? ErrorCode, bool RollbackAvailable, bool MirrorRollback)
{
    public string Label
    {
        get
        {
            var state = State switch
            {
                "BUILDING" => "正在重建", "READY" => "可切换", "ROLLBACK" => "已切换",
                "RETIRING" => "清理旧索引", "FAILED" => "失败", "DONE" => "已完成", _ => State
            };
            return $"{Generation.ToString("D")[..8]} · {state}";
        }
    }
}
internal sealed record KnowledgeCleanupPage(KnowledgeCleanup[] Jobs);
internal sealed record KnowledgeCleanup(Guid CleanupId, string Kind, Guid ResourceId, Guid KbId,
    string Status, string Phase, string? ErrorCode)
{
    public string Label
    {
        get
        {
            var kind = Kind == "LIBRARY" ? "知识库" : "文档";
            var state = Status switch
            {
                "DONE" => "已清理",
                "FAILED" => "清理失败，可重试",
                "RETRY" => "等待自动重试",
                _ => Phase switch { "VECTORS" => "清理索引", "DERIVED" => "清理解析文本",
                    "DOCUMENTS" => "清理库内文档", "FILES" or "LIBRARY_FILES" => "清理源文件", _ => "清理中" }
            };
            return $"{kind} {ResourceId.ToString("D")[..8]}：{state}" +
                (ErrorCode is "KNOWLEDGE_CHILD_CLEANUP_FAILED" ? "（请先重试失败的文档）" :
                    ErrorCode is "KNOWLEDGE_CLEANUP_PROFILE" ? "（需恢复原向量集合配置）" : "");
        }
    }
}
internal sealed record KnowledgeSearchResult(KnowledgeEvidence[] Evidence, string KeywordMode, bool RerankApplied, string[] MissingStages);
internal sealed record KnowledgeEvidence(Guid KbId, Guid ChunkId, Guid DocumentId, int Version, string Title,
    KnowledgeLocation[] Locator, string Text, string ContentHash, string? EvidenceToken)
{
    public string Label => $"{Title} · 第 {Version} 版 · {string.Join("、", Locator.Select(x => x.Label))}";
}
internal sealed record KnowledgeFilePage(KnowledgeFile[] Files);
internal sealed record KnowledgeDraftPage(KnowledgeDraft[] Documents);
internal sealed record KnowledgeDraft(Guid DocumentId, Guid VersionId, int Version, string Title,
    string ParseStatus, string? ErrorCode, int ChunkCount, KnowledgeFragment[]? Chunks, string? State, string? NormalizedHash)
{
    public string Label => $"{Title} · 第 {Version} 版 · {Status}";
    public string Status => State switch
    {
        "READY" => "索引已就绪",
        "PUBLISHED_PENDING_INDEX" => "已批准，索引处理中",
        "INDEX_FAILED" => "索引失败",
        _ => ParseLabel
    };
    private string ParseLabel => (ParseStatus, ErrorCode) switch
    {
        ("PARSED", _) => $"草稿，{ChunkCount} 个片段",
        ("NEEDS_OCR", _) => "没有可提取文字，需要 OCR",
        ("FAILED", "DOCUMENT_ENCODING_UTF8_REQUIRED") => "解析失败：文本请保存为 UTF-8",
        ("FAILED", "DOCUMENT_ENCRYPTED") => "解析失败：不支持加密文件",
        ("FAILED", _) => "解析失败",
        ("RUNNING", _) => "解析中",
        _ => "等待解析"
    };
}
internal sealed record KnowledgeIndexJob(Guid DocumentId, Guid VersionId, Guid JobId, string State, int CompletedChunks,
    int ChunkCount, string? ErrorCode)
{
    public string Status => State switch
    {
        "SUCCEEDED" => $"索引就绪 · {CompletedChunks}/{ChunkCount} 个片段",
        "FAILED" when ErrorCode is "BUDGET_EXHAUSTED" or "BUDGET_NOT_CONFIGURED" => "索引暂停：索引额度不足或尚未配置。",
        "FAILED" when ErrorCode is "INDEX_PROFILE_CHANGED" => "索引配置已改变，请联系管理员。",
        "FAILED" => "索引失败，原活动版本保持不变。可重新预览并重试。",
        _ => $"索引处理中 · 已确认 {CompletedChunks}/{ChunkCount} 个片段"
    };
}
internal sealed record KnowledgeFragment(int Ordinal, string Text, string[] TitlePath, KnowledgeLocation[] Locators)
{
    public string Label => $"{Ordinal}. {string.Join(" / ", TitlePath)} · {string.Join("、", Locators.Select(x => x.Label))}";
}
internal sealed record KnowledgeLocation(string Kind, int Start, int End, int? Page, int? Table, int? LineStart, int? LineEnd)
{
    private string Range => Start == End ? Start.ToString() : $"{Start}–{End}";
    public string Label => Kind switch
    {
        "page" => $"第 {Page} 页",
        "table" when LineStart.HasValue => $"表 {Table} · 原文第 {LineStart}–{LineEnd} 行",
        "table" => $"表 {Table} · 第 {Range} 行",
        "paragraph" => $"第 {Range} 段",
        _ => $"第 {Range} 行"
    };
}
internal sealed record KnowledgeFile(Guid FileId, string? Name, int Size, string? Sha256, string? Mime, string? State,
    string? ErrorCode, string? CleanupState, int PartBytes, int[]? UploadedParts, string? UploadTicket, Guid? DuplicateFileId)
{
    public string Label => $"{Name} · {LabelFor(State, ErrorCode)}";
    internal static string LabelFor(string? state, string? error) => (state, error) switch
    {
        ("CREATED", _) => "等待上传",
        ("UPLOADING", _) => "分片上传中",
        ("VERIFYING", "SCAN_UNAVAILABLE") => "等待安全扫描服务",
        ("VERIFYING", _) => "已上传，正在校验",
        ("AVAILABLE", _) => "文件可用，尚未发布为知识",
        ("REJECTED", "FILE_HASH_MISMATCH") => "拒绝：文件校验值不匹配",
        ("REJECTED", _) => "拒绝：内容未通过校验",
        ("EXPIRED", _) => "上传已过期",
        _ => "等待状态"
    };
}
