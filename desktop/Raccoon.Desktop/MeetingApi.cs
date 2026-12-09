using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Raccoon.Desktop.Audio;

namespace Raccoon.Desktop;

internal sealed record MeetingHeader(Guid MeetingId, string Title, string Status, string LastEventSeq, string StartedAt,
    string RowVersion = "0", bool LifecycleAvailable = false)
{
    public override string ToString() => Title;
}
internal sealed record MeetingEvent(Guid EventId, Guid MeetingId, Guid ProducerId, string ProducerEpoch, string ProducerSeq, string Kind, JsonElement Payload);
internal sealed record CloudEvent(Guid EventId, string EventSeq, string Kind, JsonElement Payload);
internal sealed record EventAck(Guid EventId, string EventSeq);
internal sealed record EventPage(CloudEvent[] Events, string LastEventSeq, string RowVersion = "0", string Status = "");
internal sealed record LifecycleAck(Guid EventId, string EventSeq, string RowVersion, string Status);
internal sealed record SummaryView(string? Status, string? ErrorCode, string? SnapshotSeq);
internal sealed record ExportPreview(string Text);
internal sealed record DesktopPreferences(string Shortcut, string OnHide, int Version)
{
    internal static readonly DesktopPreferences Default = new("Ctrl+Shift+F8", "stop", 0);
}
internal sealed record AuthTokens(string AccessToken, string RefreshToken, int ExpiresIn);
internal sealed record ScopedVersions(Guid System, Guid? Tenant, Guid? User);
internal sealed record PersonalConfig(ScopedVersions Versions, Dictionary<string, JsonElement> Effective, Dictionary<string, JsonElement> Overrides);
internal sealed record DeviceSession(Guid DeviceId, string Client, DateTimeOffset CreatedAt, DateTimeOffset LastRenewedAt, DateTimeOffset ExpiresAt, bool Current)
{
    public string Label => $"{(Client == "windows" ? "Windows 桌面" : Client == "admin" ? "管理后台" : "其他登录端")}{(Current ? " · 当前" : "")}｜登录 {CreatedAt.ToLocalTime():MM-dd HH:mm} · 续期 {LastRenewedAt.ToLocalTime():MM-dd HH:mm}";
}
internal sealed record AsrTicket(string Ticket, int ExpiresIn, string Path);
internal sealed record AnalysisLease(string Epoch, string LeaseUntil);
internal sealed record ToolImpact(string Target, string Description, string MaxCostMicros);
internal sealed record RemoteTool(string Name,string SideEffect,string MaxCostMicros,JsonElement InputSchema);
internal sealed record QuestionSkill(string Id,string Version,string PackageSha256,string Title,string Description,string[] References,string[] Triggers,bool HasScript)
{
    public string Label=>$"{Title} · {Version}";
}
public sealed record QuestionSkillSelection(string Id,string PackageSha256,string[] References);
internal sealed record ToolExecution(Guid ExecutionId, Guid TaskId, string Name, string Digest, string State, DateTimeOffset ExpiresAt,
    ToolImpact Impact, string? ReasonCode, JsonElement Result = default)
{
    public string DisplayStatus => State=="SUCCEEDED"&&Name.StartsWith("mcp/",StringComparison.Ordinal)?"远程工具已完成":StatusLabel(State);
    public string Label => $"{DisplayStatus} · {Impact.Description}";
    internal static string StatusLabel(string state) => state switch
    {
        "WAITING_APPROVAL" => "等待确认", "PREPARED" => "已确认，未执行", "DISPATCHED" => "执行中",
        "SUCCEEDED" => "已保存", "FAILED" => "未写入", "UNKNOWN" => "结果待核对", "INVALID_RESULT" => "回执需核对",
        "CANCEL_REQUESTED" => "已请求取消，结果待核对", "REJECTED" => "已拒绝", "EXPIRED" => "已过期",
        "CANCELLED_SAFE" => "已取消，未执行", _ => "状态待核对"
    };
}
internal sealed record GatewayUsage(int PromptTokens,int CompletionTokens,int TotalTokens);
internal sealed record GatewayAnswer(string Text,GatewayUsage Usage);
internal sealed record InsightDraft(string Kind,string Text,QuestionRef[] Refs,
    [property:JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] InsightItem[]? Items=null,
    [property:JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] Guid[]? KnowledgeRefs=null)
{
    internal IEnumerable<QuestionRef> AllRefs() => Refs.Concat(Items?.SelectMany(item=>item.Refs) ?? []);
}
internal sealed record ProtectedInsight(InsightDraft? Draft, KnowledgeEvidence[] Sources, ProtectedConfirmation[]? Confirmed);
internal sealed record ProtectedConfirmation(int ItemIndex,string Text);
internal sealed record InsightItem(string Kind,string Text,QuestionRef[] Refs,
    [property:JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] string[]? Alternatives=null)
{
    public string? OwnerText { get; init; }
    public string? DueText { get; init; }
    internal object ToWire() => Kind=="decision"
        ? new {kind=Kind,text=Text,refs=Refs,alternatives=Alternatives??[]}
        : (object)new {kind=Kind,text=Text,refs=Refs,ownerText=OwnerText,dueText=DueText};
}
internal sealed record ConfirmInsightItem(Guid CommandId,Guid InsightId,string InsightVersion,string ExpectedRowVersion,int ItemIndex,string Text,string? OwnerText,string? DueText);
internal sealed class CloudError(HttpStatusCode status, string? code) : Exception(code ?? "云服务请求失败")
{
    public HttpStatusCode Status { get; } = status;
    public bool Retryable => Status is HttpStatusCode.RequestTimeout or HttpStatusCode.TooManyRequests || (int)Status >= 500;
}

internal interface IMeetingTransport
{
    Task<EventPage> Pull(Guid id, ulong after, CancellationToken ct);
    Task<EventAck[]> Append(Guid id, IReadOnlyList<MeetingEvent> events, CancellationToken ct);
}

internal sealed class MeetingApi : IMeetingTransport, IDisposable
{
    public const string ConsentVersion = "cloud-event-storage-v1";
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly HttpClient _http;
    private AuthTokens? _tokens;
    internal bool DeviceSessionsAvailable { get; private set; }
    internal bool AudioDiscoveryAvailable { get; private set; }
    internal bool CapabilityExecutionsAvailable { get; private set; }
    internal bool SkillPackagesAvailable { get; private set; }
    private readonly SemaphoreSlim _session = new(1, 1);

    public MeetingApi(Uri endpoint)
    {
        if (!endpoint.IsAbsoluteUri || !string.IsNullOrEmpty(endpoint.UserInfo) ||
            (endpoint.Scheme != "https" && (endpoint.Scheme != "http" || !endpoint.IsLoopback)))
            throw new ArgumentException("云服务地址须使用 HTTPS，本地开发可使用 HTTP。", nameof(endpoint));
        _http = new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false, UseProxy = !endpoint.IsLoopback })
        {
            BaseAddress = endpoint, Timeout = Timeout.InfiniteTimeSpan
        };
    }

    public async Task<Guid> Login(string email, string password, Guid? requiredUser, CancellationToken ct)
    {
        await _session.WaitAsync(ct);
        try
        {
            var issued = await Send<AuthTokens>(HttpMethod.Post, "v1/auth/login", new { email, password, client = "windows" }, null, ct);
            var principal = await Send<Identity>(HttpMethod.Get, "v1/auth/me", null, issued.AccessToken, ct);
            if (principal.UserId == Guid.Empty || requiredUser.HasValue && requiredUser != principal.UserId)
            {
                await Send<JsonElement>(HttpMethod.Post, "v1/auth/logout", new { issued.RefreshToken }, issued.AccessToken, ct);
                throw new CloudError(HttpStatusCode.Forbidden, "请使用原账号重新登录");
            }
            _tokens = issued;
            DeviceSessionsAvailable = principal.DeviceSessionsAvailable;
            AudioDiscoveryAvailable = principal.AudioDiscoveryAvailable;
            CapabilityExecutionsAvailable = principal.CapabilityExecutionsAvailable;
            SkillPackagesAvailable = principal.SkillPackagesAvailable;
            return principal.UserId;
        }
        finally { _session.Release(); }
    }
    public async Task Logout(CancellationToken ct)
    {
        await _session.WaitAsync(ct);
        try
        {
            var old = _tokens;
            _tokens = null;
            DeviceSessionsAvailable = false;
            AudioDiscoveryAvailable = false;
            CapabilityExecutionsAvailable = false;
            SkillPackagesAvailable = false;
            if (old is not null)
                await Send<JsonElement>(HttpMethod.Post, "v1/auth/logout", new { old.RefreshToken }, old.AccessToken, ct);
        }
        finally { _session.Release(); }
    }
    public async Task<MeetingHeader[]> List(CancellationToken ct) =>
        (await Auth<MeetingList>(HttpMethod.Get, "v1/meetings", null, ct)).Meetings;
    internal async Task<DeviceSession[]> Devices(CancellationToken ct) =>
        (await Auth<DeviceSessionPage>(HttpMethod.Get, "v1/auth/devices", null, ct)).Devices;
    internal Task RevokeDevice(Guid id, CancellationToken ct) =>
        Auth<JsonElement>(HttpMethod.Delete, $"v1/auth/devices/{id:D}", null, ct);
    internal async Task<ToolExecution[]> ToolExecutions(Guid meeting, CancellationToken ct) =>
        (await Auth<ToolExecutionPage>(HttpMethod.Get, $"v1/meetings/{meeting:D}/tool-executions", null, ct)).Executions;
    internal Task<ToolExecution> ProposeToolTask(Guid meeting, Guid owner, string epoch, Guid id, Guid taskId, string text, CancellationToken ct) =>
        ProposeTool(meeting,owner,epoch,id,taskId,"tool/record-meeting-task@1.0.0",new { text },ct);
    internal Task<ToolExecution> ProposeTool(Guid meeting, Guid owner, string epoch, Guid id, Guid taskId, string name, object input, CancellationToken ct) =>
        Auth<ToolExecution>(HttpMethod.Post, $"v1/meetings/{meeting:D}/tool-executions",
            new { executionId=id, taskId, ownerId=owner, epoch, name, input }, ct);
    internal async Task<RemoteTool[]> RemoteTools(Guid meeting, CancellationToken ct) =>
        (await Auth<RemoteToolPage>(HttpMethod.Get, $"v1/meetings/{meeting:D}/remote-tools", null, ct)).Tools;
    internal Task<ToolExecution> DecideToolTask(Guid meeting, ToolExecution action, bool approved, CancellationToken ct) =>
        Auth<ToolExecution>(HttpMethod.Post, $"v1/meetings/{meeting:D}/tool-executions/{action.ExecutionId:D}/decision",
            new { action.Digest, approved }, ct);
    internal Task<ToolExecution> DispatchToolTask(Guid meeting, Guid id, CancellationToken ct) =>
        Auth<ToolExecution>(HttpMethod.Post, $"v1/meetings/{meeting:D}/tool-executions/{id:D}/dispatch", null, ct);
    internal Task<ToolExecution> ToolTaskStatus(Guid meeting, Guid id, bool reconcile, CancellationToken ct) =>
        Auth<ToolExecution>(reconcile?HttpMethod.Post:HttpMethod.Get,
            $"v1/meetings/{meeting:D}/tool-executions/{id:D}"+(reconcile?"/reconcile":""), null, ct);
    internal Task CancelToolTask(Guid meeting, Guid id, CancellationToken ct) =>
        Auth<JsonElement>(HttpMethod.Post, $"v1/meetings/{meeting:D}/tool-executions/{id:D}/cancel", null, ct);
    internal Task<PersonalConfig> PersonalSettings(CancellationToken ct) =>
        Auth<PersonalConfig>(HttpMethod.Get, "v1/config/user", null, ct);
    internal async Task<AudioDiscoveryRules> WindowsAudioDiscovery(CancellationToken ct) =>
        AudioDiscoveryRules.FromCloud(await Auth<AudioDiscoverySnapshot>(HttpMethod.Get, "v1/config/windows-audio-discovery?revision=1", null, ct));
    internal Task<PersonalConfig> PublishPersonalSettings(ScopedVersions version, Dictionary<string, JsonElement> values, CancellationToken ct) =>
        Auth<PersonalConfig>(HttpMethod.Post, "v1/config/user/publish", new { expected = version, values }, ct);
    public Task<MeetingHeader> Create(Guid commandId, string title, CancellationToken ct) =>
        Auth<MeetingHeader>(HttpMethod.Post, "v1/meetings", new { commandId, title, consentVersion = ConsentVersion }, ct);
    public Task<LifecycleAck> Transition(Guid id, string action, Guid commandId, string expectedRowVersion, CancellationToken ct) =>
        Auth<LifecycleAck>(HttpMethod.Post, $"v1/meetings/{id:D}:{action}", new { commandId, expectedRowVersion }, ct);
    public Task<SummaryView> Summary(Guid id, CancellationToken ct) =>
        Auth<SummaryView>(HttpMethod.Get, $"v1/meetings/{id:D}/summary", null, ct);
    public Task<ExportPreview> Preview(Guid id, string format, string[] sections, CancellationToken ct) =>
        Auth<ExportPreview>(HttpMethod.Post, $"v1/meetings/{id:D}/summary/export-preview", new { format, sections }, ct);
    public Task<DesktopPreferences> DesktopSettings(CancellationToken ct) =>
        Auth<DesktopPreferences>(HttpMethod.Get, "v1/me/desktop-preferences", null, ct);
    public Task<DesktopPreferences> SaveDesktopSettings(DesktopPreferences candidate, CancellationToken ct) =>
        Auth<DesktopPreferences>(HttpMethod.Put, "v1/me/desktop-preferences",
            new { candidate.Shortcut, candidate.OnHide, expectedVersion = candidate.Version }, ct);
    internal async Task<KnowledgeLibrary[]> KnowledgeLibraries(CancellationToken ct) =>
        (await Auth<KnowledgeLibraryPage>(HttpMethod.Get, "v1/knowledge/libraries", null, ct)).Libraries;
    internal async Task<KnowledgeLibrary[]> ManagedKnowledgeLibraries(CancellationToken ct) =>
        (await Auth<KnowledgeLibraryPage>(HttpMethod.Get, "v1/knowledge/manage/libraries", null, ct)).Libraries;
    internal Task<KnowledgeMutation> MutateKnowledge(string kind, Guid id, string action, string expectedVersion, Guid commandId, CancellationToken ct) =>
        Auth<KnowledgeMutation>(HttpMethod.Post, $"v1/knowledge/{kind}/{id:D}/lifecycle/{action}", new { commandId, expectedVersion }, ct);
    internal async Task<KnowledgeCleanup[]> KnowledgeCleanupJobs(CancellationToken ct) =>
        (await Auth<KnowledgeCleanupPage>(HttpMethod.Get, "v1/knowledge/cleanup", null, ct)).Jobs;
    internal Task<KnowledgeCleanup> RetryKnowledgeCleanup(Guid cleanupId, CancellationToken ct) =>
        Auth<KnowledgeCleanup>(HttpMethod.Post, $"v1/knowledge/cleanup/{cleanupId:D}/retry", null, ct);
    internal Task<GenerationPage> KnowledgeGenerations(Guid kb, CancellationToken ct) =>
        Auth<GenerationPage>(HttpMethod.Get, $"v1/knowledge/libraries/{kb:D}/generations", null, ct);
    internal Task<GenerationRun> StartKnowledgeGeneration(Guid kb, Guid commandId, Guid releaseId, Guid expectedGeneration, bool mirrorRollback,
        CancellationToken ct) =>
        Auth<GenerationRun>(HttpMethod.Post, $"v1/knowledge/libraries/{kb:D}/generations",
            new { commandId, releaseId, expectedGeneration, approved = true, mirrorRollback }, ct);
    internal Task<GenerationRun> ChangeKnowledgeGeneration(Guid kb, Guid generation, string action, CancellationToken ct) =>
        Auth<GenerationRun>(HttpMethod.Post, $"v1/knowledge/libraries/{kb:D}/generations/{generation:D}/{action}", null, ct);
    internal Task<KnowledgeLibrary> CreateKnowledgeLibrary(string name, CancellationToken ct) =>
        Auth<KnowledgeLibrary>(HttpMethod.Post, "v1/knowledge/libraries", new { name }, ct);
    internal async Task<KnowledgeFile[]> KnowledgeFiles(Guid kbId, CancellationToken ct) =>
        (await Auth<KnowledgeFilePage>(HttpMethod.Get, $"v1/knowledge/libraries/{kbId:D}/files", null, ct)).Files;
    internal Task<KnowledgeFile> CreateUpload(Guid commandId, Guid kbId, string name, int size, string sha256, string mime,
        bool allowDuplicate, CancellationToken ct) => Auth<KnowledgeFile>(HttpMethod.Post, "v1/files/upload-intents",
        new { commandId, kbId, name, size, sha256, mime, allowDuplicate }, ct);
    internal Task<KnowledgeFile> KnowledgeFileState(Guid fileId, CancellationToken ct) =>
        Auth<KnowledgeFile>(HttpMethod.Get, $"v1/files/{fileId:D}", null, ct);
    internal Task<KnowledgeFile> RenewKnowledgeUpload(Guid fileId, CancellationToken ct) =>
        Auth<KnowledgeFile>(HttpMethod.Post, $"v1/files/{fileId:D}:renew-upload", null, ct);
    internal Task<KnowledgeFile> CompleteKnowledgeUpload(Guid fileId, CancellationToken ct) =>
        Auth<KnowledgeFile>(HttpMethod.Post, $"v1/files/{fileId:D}:complete", null, ct);
    internal Task<JsonElement> PutKnowledgePart(Guid fileId, int number, string ticket, byte[] bytes, int count, CancellationToken ct) =>
        Auth<JsonElement>(HttpMethod.Put, $"v1/files/{fileId:D}/parts/{number}", new UploadBody(ticket, bytes, count), ct);
    internal async Task<KnowledgeDraft[]> KnowledgeDrafts(Guid kbId, CancellationToken ct) =>
        (await Auth<KnowledgeDraftPage>(HttpMethod.Get, $"v1/knowledge/libraries/{kbId:D}/documents", null, ct)).Documents;
    internal Task<KnowledgeDraft> CreateKnowledgeDraft(Guid kbId, Guid fileId, Guid commandId, string title, CancellationToken ct) =>
        Auth<KnowledgeDraft>(HttpMethod.Post, "v1/knowledge/documents", new { kbId, fileId, commandId, title }, ct);
    internal Task<KnowledgeDraft> NextKnowledgeDraft(Guid kbId, Guid fileId, Guid commandId, KnowledgeDraft current, CancellationToken ct) =>
        Auth<KnowledgeDraft>(HttpMethod.Post, $"v1/knowledge/documents/{current.DocumentId:D}/versions",
            new { kbId, fileId, commandId, title = current.Title, expectedVersion = current.Version }, ct);
    internal Task<KnowledgeDraft> PreviewKnowledgeDraft(Guid versionId, int after, CancellationToken ct) =>
        Auth<KnowledgeDraft>(HttpMethod.Get, $"v1/knowledge/versions/{versionId:D}/preview?after={after}", null, ct);
    internal Task<KnowledgeIndexJob> PublishKnowledgeDraft(KnowledgeDraft draft, Guid commandId, bool retry, CancellationToken ct) =>
        Auth<KnowledgeIndexJob>(HttpMethod.Post, $"v1/knowledge/documents/{draft.DocumentId:D}:{(retry ? "retry-index" : "publish")}",
            new { commandId, draft.VersionId, expectedVersion = draft.Version, draft.NormalizedHash, approved = true }, ct);
    internal Task<KnowledgeIndexJob> KnowledgeIndexStatus(Guid versionId, CancellationToken ct) =>
        Auth<KnowledgeIndexJob>(HttpMethod.Get, $"v1/knowledge/versions/{versionId:D}/index", null, ct);
    internal async Task<KnowledgeLibrary[]> SearchableLibraries(CancellationToken ct) =>
        (await Auth<KnowledgeLibraryPage>(HttpMethod.Get, "v1/retrieval/libraries", null, ct)).Libraries;
    internal Task<KnowledgeSearchResult> SearchKnowledge(Guid kbId, string query, bool semantic, CancellationToken ct) =>
        Auth<KnowledgeSearchResult>(HttpMethod.Post, "v1/retrieval/search", new { kbIds = new[] { kbId }, query, semantic }, ct);
    internal Task<KnowledgeEvidence> OpenKnowledgeSource(string evidenceToken, CancellationToken ct) =>
        Auth<KnowledgeEvidence>(HttpMethod.Post, "v1/retrieval/evidence", new { evidenceToken }, ct);
    private sealed record UploadBody(string Ticket, byte[] Bytes, int Count);
    public Task<EventPage> Pull(Guid id, ulong after, CancellationToken ct) =>
        Auth<EventPage>(HttpMethod.Get, FormattableString.Invariant($"v1/meetings/{id:D}/events?afterSeq={after}&limit=32"), null, ct);
    public async Task<EventAck[]> Append(Guid id, IReadOnlyList<MeetingEvent> events, CancellationToken ct) =>
        (await Auth<AckPage>(HttpMethod.Post, $"v1/meetings/{id:D}/events:append", new { batchId = events[0].EventId, events }, ct)).Acks;
    public Task<AsrTicket> RequestTranscription(Guid id, string trackId, Guid streamId, uint captureEpoch, CancellationToken ct) =>
        Auth<AsrTicket>(HttpMethod.Post, $"v1/meetings/{id:D}/asr-tickets",
            new { trackId, streamId, captureEpoch, consentVersion = "live-transcription-v1" }, ct);
    public Uri TranscriptionSocket(AsrTicket ticket)
    {
        if (ticket.Path != "/v1/asr/relay" || ticket.Ticket is null || ticket.Ticket.Length != 43)
            throw new InvalidDataException("转写票据无效");
        var endpoint = new Uri(_http.BaseAddress!, ticket.Path);
        return new UriBuilder(endpoint) { Scheme = endpoint.Scheme == "https" ? "wss" : "ws", Port = endpoint.Port }.Uri;
    }

    private Task<T> Auth<T>(HttpMethod method, string path, object? body, CancellationToken ct) =>
        Authorized(token => Send<T>(method, path, body, token, ct), ct);
    private async Task<T> Authorized<T>(Func<string,Task<T>> run, CancellationToken ct)
    {
        var initial = _tokens ?? throw new CloudError(HttpStatusCode.Unauthorized, "请先登录");
        try { return await run(initial.AccessToken); }
        catch (CloudError e) when (e.Status == HttpStatusCode.Unauthorized)
        {
            await _session.WaitAsync(ct);
            try
            {
                if (ReferenceEquals(initial, _tokens))
                {
                    // If the refresh response is lost the token may already be rotated.
                    // Ask for a new login rather than retry the possibly consumed token.
                    _tokens = null;
                    _tokens = await Send<AuthTokens>(HttpMethod.Post, "v1/auth/refresh", new { initial.RefreshToken }, null, ct);
                }
                initial = _tokens ?? throw new CloudError(HttpStatusCode.Unauthorized, "请重新登录");
            }
            finally { _session.Release(); }
            return await run(initial.AccessToken);
        }
    }

    public Task<AnalysisLease> AcquireAnalysis(Guid meetingId, Guid ownerId, CancellationToken ct) =>
        Auth<AnalysisLease>(HttpMethod.Post, $"v1/meetings/{meetingId:D}/analysis-lease", new { ownerId }, ct);
    public Task ReleaseAnalysis(Guid meetingId, Guid ownerId, string epoch, CancellationToken ct) =>
        Auth<JsonElement>(HttpMethod.Post, $"v1/meetings/{meetingId:D}/analysis-lease/release", new { ownerId, epoch }, ct);
    public Task<GatewayAnswer> Analyze(Guid meetingId, Guid ownerId, string epoch, Guid taskId, string prompt, CancellationToken ct,
        string[]? knowledge = null,QuestionSkillSelection? skill=null) =>
        Authorized(token => ReadAnalysis(meetingId, ownerId, epoch, taskId, prompt, token, ct, null, knowledge: knowledge,skill:skill), ct);
    internal async Task<QuestionSkill[]> QuestionSkills(Guid meeting,CancellationToken ct) =>
        (await Auth<QuestionSkillPage>(HttpMethod.Get,$"v1/meetings/{meeting:D}/skills",null,ct)).Skills;
    public Task<GatewayAnswer> GenerateInsight(Guid meetingId,Guid ownerId,string epoch,Guid taskId,QuestionRef[] sourceRefs,CancellationToken ct,
        string? focus=null, Guid? knowledgeKbId=null) =>
        Authorized(token=>ReadAnalysis(meetingId,ownerId,epoch,taskId,"分析指定的已保存转写",token,ct,sourceRefs,focus,knowledgeKbId:knowledgeKbId),ct);
    public Task<EventAck> PublishInsight(Guid meetingId,Guid ownerId,string epoch,Guid taskId,InsightDraft draft,CancellationToken ct) =>
        Auth<EventAck>(HttpMethod.Post,$"v1/meetings/{meetingId:D}/insights",new {ownerId,epoch,taskId,draft=InsightWire(draft)},ct);
    private static object InsightWire(InsightDraft draft)
    {
        var payload=new Dictionary<string,object?> {["kind"]=draft.Kind,["text"]=draft.Text,["refs"]=draft.Refs};
        if(draft.Kind=="deep")payload["items"]=draft.Items?.Select(item=>item.ToWire()).ToArray();
        if(draft.KnowledgeRefs is not null)payload["knowledgeRefs"]=draft.KnowledgeRefs;
        return payload;
    }
    internal Task<ProtectedInsight> KnowledgeInsight(Guid meetingId,Guid taskId,CancellationToken ct) =>
        Auth<ProtectedInsight>(HttpMethod.Get,$"v1/meetings/{meetingId:D}/insights/{taskId:D}/knowledge",null,ct);
    internal Task<JsonElement> CheckKnowledgeInsight(Guid meetingId,Guid taskId,CancellationToken ct) =>
        Auth<JsonElement>(HttpMethod.Get,$"v1/meetings/{meetingId:D}/insights/{taskId:D}/knowledge?check=true",null,ct);
    public Task<EventAck> ConfirmItem(Guid meetingId,string kind,ConfirmInsightItem item,CancellationToken ct)
    {
        var common=new Dictionary<string,object?> {
            ["commandId"]=item.CommandId,["insightId"]=item.InsightId,["insightVersion"]=item.InsightVersion,
            ["expectedRowVersion"]=item.ExpectedRowVersion,["itemIndex"]=item.ItemIndex,["text"]=item.Text
        };
        var path=kind switch {"decision"=>"decisions:confirm","action"=>"actions:confirm",_=>throw new ArgumentException(nameof(kind))};
        if(kind=="action"){ common["ownerText"]=item.OwnerText;common["dueText"]=item.DueText; }
        return Auth<EventAck>(HttpMethod.Post,$"v1/meetings/{meetingId:D}/{path}",common,ct);
    }
    public Task RenewAnalysis(Guid meetingId,Guid ownerId,string epoch,CancellationToken ct) =>
        Auth<JsonElement>(HttpMethod.Post,$"v1/meetings/{meetingId:D}/analysis-lease/renew",new {ownerId,epoch},ct);

    private async Task<GatewayAnswer> ReadAnalysis(Guid meetingId, Guid ownerId, string epoch, Guid taskId, string prompt,
        string token, CancellationToken ct,QuestionRef[]? sourceRefs,string? focus=null,string[]? knowledge=null,Guid? knowledgeKbId=null,
        QuestionSkillSelection? skill=null)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(32));
        using var request = new HttpRequestMessage(HttpMethod.Post, "v1/model/chat/completions");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        var payload = new Dictionary<string,object>
        {
            ["meetingId"]=meetingId,["ownerId"]=ownerId,["epoch"]=epoch,["taskId"]=taskId,["stream"]=true,
            ["max_tokens"]=focus is null?1024:1536,["messages"]=new[] { new { role = "user", content = prompt } }
        };
        if(sourceRefs is not null){payload["purpose"]=focus is null?"insight":"deep";payload["sourceRefs"]=sourceRefs;}
        if(focus is not null)payload["focus"]=focus;
        if(knowledge is { Length:>0 })payload["knowledgeEvidence"]=knowledge;
        if(knowledgeKbId is { } kb)payload["knowledgeKbId"]=kb;
        if(skill is not null)payload["skill"]=skill;
        request.Content = JsonContent.Create(payload,options:MeetingQuestion.Inline);
        using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
        if (!response.IsSuccessStatusCode)
        {
            string? code = null;
            if (response.Content.Headers.ContentLength is > 0 and <= 8192)
            {
                try { code = (await response.Content.ReadFromJsonAsync<ApiError>(Json, deadline.Token))?.Code; }
                catch (JsonException) { }
            }
            throw new CloudError(response.StatusCode, code);
        }
        if (response.Content.Headers.ContentType?.MediaType != "text/event-stream")
            throw new InvalidDataException("分析响应不是事件流");
        await using var stream = await response.Content.ReadAsStreamAsync(deadline.Token);
        using var reader = new StreamReader(stream, new UTF8Encoding(false, true));
        var answer = new StringBuilder();
        var fields = new StringBuilder();
        var total = 0;
        var finished = false;
        GatewayUsage? usage = null;
        while (await reader.ReadLineAsync(deadline.Token) is { } line)
        {
            total += line.Length + 1;
            if (total > 256 * 1024 || line.Length > 128 * 1024) throw new InvalidDataException("分析响应太长");
            if (line.StartsWith("data:", StringComparison.Ordinal))
            {
                if (fields.Length > 0) fields.Append('\n');
                fields.Append(line.AsSpan(line.StartsWith("data: ", StringComparison.Ordinal) ? 6 : 5));
                continue;
            }
            if (line.Length != 0 || fields.Length == 0) continue;
            var data = fields.ToString(); fields.Clear();
            if (data == "[DONE]")
            {
                if (!finished || usage is null || answer.Length == 0) throw new InvalidDataException("分析结果不完整");
                return new GatewayAnswer(answer.ToString(), usage);
            }
            using var doc = JsonDocument.Parse(data);
            var chunk = doc.RootElement;
            if (chunk.TryGetProperty("error", out var error))
                throw new CloudError(HttpStatusCode.BadGateway, error.TryGetProperty("code", out var name) ? name.GetString() : null);
            if (!chunk.TryGetProperty("id", out var id) || id.GetString() != $"chatcmpl-{taskId:D}")
                throw new InvalidDataException("分析任务不匹配");
            foreach (var choice in chunk.GetProperty("choices").EnumerateArray())
            {
                if (choice.GetProperty("delta").TryGetProperty("content", out var text)) answer.Append(text.GetString());
                if (choice.GetProperty("finish_reason").ValueKind == JsonValueKind.String)
                {
                    if (choice.GetProperty("finish_reason").GetString() != "stop") throw new InvalidDataException("分析未完整结束");
                    finished = true;
                }
            }
            if (chunk.TryGetProperty("usage", out var value))
                usage = new GatewayUsage(value.GetProperty("prompt_tokens").GetInt32(),
                    value.GetProperty("completion_tokens").GetInt32(), value.GetProperty("total_tokens").GetInt32());
        }
        throw new InvalidDataException("连接中断，未收到完整的分析结果");
    }

    private async Task<T> Send<T>(HttpMethod method, string path, object? body, string? token, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(body is UploadBody ? 100 : 10));
        using var request = new HttpRequestMessage(method, path);
        if (body is UploadBody part)
        {
            request.Content = new ByteArrayContent(part.Bytes, 0, part.Count);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            request.Headers.Add("x-raccoon-upload", part.Ticket);
        }
        else if (body is not null) request.Content = JsonContent.Create(body, options: Json);
        if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        try
        {
            using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
            if (response.StatusCode == HttpStatusCode.NoContent) return default!;
            const int maxResponse = 9 * 1024 * 1024;
            if (response.Content.Headers.ContentLength > maxResponse) throw new InvalidDataException("云响应过大");
            await using var stream = await response.Content.ReadAsStreamAsync(deadline.Token);
            using var bytes = new MemoryStream();
            var chunk = new byte[8192];
            int count;
            while ((count = await stream.ReadAsync(chunk.AsMemory(), deadline.Token)) > 0)
            {
                if (bytes.Length + count > maxResponse) throw new InvalidDataException("云响应过大");
                bytes.Write(chunk, 0, count);
            }
            bytes.Position = 0;
            if (!response.IsSuccessStatusCode)
            {
                string? code = null;
                try { code = (await JsonSerializer.DeserializeAsync<ApiError>(bytes, Json, deadline.Token))?.Code; }
                catch (JsonException) { }
                throw new CloudError(response.StatusCode, code);
            }
            return await JsonSerializer.DeserializeAsync<T>(bytes, Json, deadline.Token) ??
                throw new InvalidDataException("云响应无效");
        }
        catch (OperationCanceledException e) when (!ct.IsCancellationRequested)
        { throw new TimeoutException("云服务响应超时", e); }
    }

    public void Dispose() { _tokens = null; _http.Dispose(); }
    private sealed record ApiError(string Code);
    private sealed record Identity(Guid UserId, bool DeviceSessionsAvailable = false, bool AudioDiscoveryAvailable = false,
        bool CapabilityExecutionsAvailable = false,bool SkillPackagesAvailable=false);
    private sealed record QuestionSkillPage(QuestionSkill[] Skills);
    private sealed record ToolExecutionPage(ToolExecution[] Executions);
    private sealed record RemoteToolPage(RemoteTool[] Tools);
    private sealed record DeviceSessionPage(DeviceSession[] Devices);
    private sealed record MeetingList(MeetingHeader[] Meetings);
    private sealed record AckPage(EventAck[] Acks);
}
