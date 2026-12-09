using System.Text.Json;
using Raccoon.Desktop;
using Raccoon.Desktop.Audio;

using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(25));
var ct = deadline.Token;
var origin = new Uri(args[0] + "/");
var input = await Console.In.ReadLineAsync(ct) ?? throw new InvalidOperationException("Missing test login");
var login = JsonSerializer.Deserialize<Login>(input, MeetingApi.Json) ?? throw new InvalidOperationException("Invalid test login");
using var api = new MeetingApi(origin);
await api.Login(login.Email, login.Password, null, ct);
if (args.Contains("--skill"))
{
    Require(api.SkillPackagesAvailable,"Skill routes advertised");
    var skillMeeting=Guid.Parse(args[2]);
    var skillOwner=Guid.Parse(args[3]);
    var skillEpoch=args[4];
    var available=(await api.QuestionSkills(skillMeeting,ct)).Single();
    Require(available.Version=="1.0.0"&&available.References.Length==2,"desktop sees rolled-back Skill metadata");
    var selected=new QuestionSkillSelection(available.Id,available.PackageSha256,["references/example.md"]);
    var answer=await api.Analyze(skillMeeting,skillOwner,skillEpoch,Guid.NewGuid(),"格式参考",ct,skill:selected);
    Require(answer.Text=="可见草稿","pinned Skill question returns the complete response");
    Console.WriteLine("Desktop Skill: approved list, explicit reference and pinned question passed.");
    return;
}
if (args.Contains("--mcp"))
{
    var remoteMeeting=Guid.Parse(args[2]);
    var leaseOwner=Guid.Parse(args[3]);
    var remoteEpoch=args[4];
    const string text="桌面远端工具探针";
    var tool=(await api.RemoteTools(remoteMeeting,ct)).Single();
    Require(tool.Name=="mcp/demo/lookup"&&tool.InputSchema.ValueKind==JsonValueKind.Object,"only reviewed tool is offered");
    var draft=await api.ProposeTool(remoteMeeting,leaseOwner,remoteEpoch,Guid.NewGuid(),Guid.NewGuid(),tool.Name,new { text },ct);
    Require(draft.State=="WAITING_APPROVAL"&&draft.Impact.Target.Contains("ops.example.com"),"preview identifies the remote destination");
    Require((await api.DecideToolTask(remoteMeeting,draft,true,ct)).State=="PREPARED","approval persisted");
    var result=await api.DispatchToolTask(remoteMeeting,draft.ExecutionId,ct);
    Require(result.State=="SUCCEEDED"&&result.Result.GetProperty("text").GetString()==text,"certified remote result returns through the desktop transport");
    Console.WriteLine("Desktop MCP: tenant-bound discovery, named tool, human approval and exact output passed.");
    return;
}
if (args.Contains("--tools"))
{
    Require(api.CapabilityExecutionsAvailable, "tool capability visible for the authorized user");
    var toolMeeting = Guid.Parse(args[2]);
    var owner = Guid.Parse(args[3]);
    var epoch = args[4];
    var id = Guid.NewGuid();
    const string text = "桌面审批探针：核对会议后续事项";
    var preview = await api.ProposeToolTask(toolMeeting, owner, epoch, id, Guid.NewGuid(), text, ct);
    Require(preview.State == "WAITING_APPROVAL" && preview.Impact.Description.Contains(text), "draft displays the exact proposed task");
    var approved = await api.DecideToolTask(toolMeeting, preview, true, ct);
    Require(approved.State == "PREPARED", "explicit approval creates prepared work");
    var sent = await api.DispatchToolTask(toolMeeting, id, ct);
    Require(sent.State == "SUCCEEDED" && sent.Result.GetProperty("eventId").GetGuid() == id, "run returns the recorded note ID");
    Require((await api.ToolTaskStatus(toolMeeting, id, false, ct)).State == "SUCCEEDED", "same ID can be checked later");
    Require((await api.ToolExecutions(toolMeeting, ct)).Single(x => x.ExecutionId == id).State == "SUCCEEDED", "history can recover completed status");
    Console.WriteLine("Desktop client: tool preview, explicit approval, dispatch, status, and recovery history passed.");
    return;
}
if (args.Contains("--audio-discovery"))
{
    Require(api.AudioDiscoveryAvailable, "server advertises discovery capability");
    var rules = await api.WindowsAudioDiscovery(ct);
    Require(rules.ReleaseId != Guid.Empty && rules.Find("Feishu") is not null && rules.Find("wemeet") is null,
        "fetched active release disables omitted adapters");
    var alias = rules.Find("FeishuAlias")!;
    var publisher = alias.Publishers.Single();
    Require(alias.Accepts("FeishuAlias", publisher, "Feishu.exe"), "approved signed identity accepts an allowed alias");
    Require(!alias.Accepts("FeishuAlias", publisher, "unrelated.exe") && !alias.Accepts("FeishuAlias", null, "Feishu.exe"),
        "alias needs both approved publisher and signed original filename");
    try
    {
        _ = AudioDiscoveryRules.FromCloud(new(1, Guid.NewGuid(), new() { ["feishu"] = new(["Feishu"], ["Unexpected publisher"]) }));
        throw new InvalidOperationException("Invalid cloud publisher accepted");
    }
    catch (System.IO.InvalidDataException) { }
    Console.WriteLine("Desktop discovery passed: active version, omitted adapter, matched alias and pinned publisher.");
    return;
}
if (args.Contains("--scope-config"))
{
    const string key = "desktop.captionFontSize";
    var current = await api.PersonalSettings(ct);
    var inherited = current.Effective[key].GetInt32();
    Require(!current.Overrides.ContainsKey(key), "inherit by default");
    var changed = await api.PublishPersonalSettings(current.Versions, new() { [key] = JsonSerializer.SerializeToElement(31) }, ct);
    Require(changed.Versions.User != null && changed.Effective[key].GetInt32() == 31, "apply personal caption size");
    var reset = await api.PublishPersonalSettings(changed.Versions, new(), ct);
    Require(!reset.Overrides.ContainsKey(key) && reset.Effective[key].GetInt32() == inherited, "reset to tenant caption size");
    Console.WriteLine("Desktop client: scoped caption settings and reset passed.");
    return;
}
if (args.Contains("--devices"))
{
    Require(api.DeviceSessionsAvailable, "device capability response");
    using var other = new MeetingApi(origin);
    await other.Login(login.Email, login.Password, null, ct);
    var list = await api.Devices(ct);
    var target = list.Single(x => !x.Current && x.Client == "windows");
    Require(list.Single(x => x.Current).Client == "windows", "current session and Windows label");
    await api.RevokeDevice(target.DeviceId, ct);
    Require((await api.Devices(ct)).All(x => x.DeviceId != target.DeviceId), "revoked device disappears");
    try { await other.Devices(ct); throw new Exception("Revoked client could still list devices"); }
    catch (CloudError error) when (error.Status == System.Net.HttpStatusCode.Unauthorized) { }
    await api.Logout(ct);
    Console.WriteLine("Desktop client: list, revoke, reauthentication and logout passed.");
    return;
}
if (args.Contains("--retrieval"))
{
    var kb = (await api.SearchableLibraries(ct)).Single();
    var result = await api.SearchKnowledge(kb.KbId, "XT-2026 保修", true, ct);
    Require(result.RerankApplied && result.Evidence.Length == 2, "hybrid retrieval and rerank");
    var evidence = result.Evidence.Single(x => x.Text.Contains("三年"));
    Require(evidence.EvidenceToken is not null, "signed evidence");
    var source = await api.OpenKnowledgeSource(evidence.EvidenceToken!, ct);
    Require(source.ChunkId == evidence.ChunkId && source.Locator.Single().Start == 3, "open citation with location");
    var meetingId = Guid.Parse(args[2]);
    var holder = Guid.NewGuid();
    var lease = await api.AcquireAnalysis(meetingId, holder, ct);
    try
    {
        var answer = await api.Analyze(meetingId, holder, lease.Epoch, Guid.NewGuid(),
            MeetingQuestion.Prompt("保修多久？", [], knowledge: true), ct, [evidence.EvidenceToken!]);
        var draft = MeetingQuestion.Parse(answer.Text, [], [evidence]);
        Require(draft.KnowledgeRefs?.Single() == evidence.ChunkId, "knowledge question cites verified source");
        if (args.Length>3 && Guid.TryParse(args[3],out var segmentId))
        {
            var taskId=Guid.NewGuid();
            var report=await api.GenerateInsight(meetingId,holder,lease.Epoch,taskId,[new QuestionRef(segmentId,1)],ct,"XT-2026 保修",kb.KbId);
            var deep=JsonSerializer.Deserialize<InsightDraft>(report.Text,MeetingApi.Json)!;
            Require(deep.KnowledgeRefs?.Single()==evidence.ChunkId,"deep bridge kept the selected knowledge library and cited the expected document");
            await api.CheckKnowledgeInsight(meetingId,taskId,ct);
            Require((await api.KnowledgeInsight(meetingId,taskId,ct)).Sources.Any(x=>x.ChunkId==evidence.ChunkId),"deep evidence source can be opened");
            await api.PublishInsight(meetingId,holder,lease.Epoch,taskId,deep,ct);
            Require((await api.KnowledgeInsight(meetingId,taskId,ct)).Draft?.KnowledgeRefs?.Single()==evidence.ChunkId,"deep evidence survives the protected publish wire");
        }
    }
    finally { await api.ReleaseAnalysis(meetingId, holder, lease.Epoch, ct); }
    Console.WriteLine("Desktop client: hybrid retrieval, source and signed knowledge answer passed.");
    return;
}
if (args.Contains("--index-status"))
{
    var job = await api.KnowledgeIndexStatus(Guid.Parse(args[2]), ct);
    Require(job.State == "SUCCEEDED" && job.CompletedChunks == job.ChunkCount && job.ChunkCount > 0,
        "published version index readback");
    Require(job.Status.StartsWith("索引就绪"), "desktop status binding");
    Console.WriteLine("Desktop client: verified index status and progress passed.");
    return;
}
if (args.Contains("--knowledge"))
{
    var library = await api.CreateKnowledgeLibrary("桌面文件联调", ct);
    Require((await api.KnowledgeLibraries(ct)).Any(k => k.KbId == library.KbId), "knowledge library reload");
    var bytes = System.Text.Encoding.UTF8.GetBytes("由 .NET 客户端上传的合成文字");
    var digest = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(bytes));
    var uploadCommand = Guid.NewGuid();
    var file = await api.CreateUpload(uploadCommand, library.KbId, "合成.txt", bytes.Length, digest, "text/plain", false, ct);
    Require(file.UploadTicket is not null && file.FileId != Guid.Empty, "upload authorization receipt");
    await api.PutKnowledgePart(file.FileId, 1, file.UploadTicket!, bytes, bytes.Length, ct);
    var resumed = await api.RenewKnowledgeUpload(file.FileId, ct);
    Require(resumed.UploadTicket is not null && resumed.UploadedParts?.SequenceEqual([1]) == true, "confirmed parts survive ticket renewal");
    Require((await api.CompleteKnowledgeUpload(file.FileId, ct)).State == "VERIFYING", "durable verification transition");
    while ((await api.KnowledgeFileState(file.FileId, ct)).State == "VERIFYING") await Task.Delay(100, ct);
    Require((await api.KnowledgeFiles(library.KbId, ct)).Single().State == "AVAILABLE", "verified files reload");
    if (args.Contains("--documents"))
    {
        var draft = await api.CreateKnowledgeDraft(library.KbId, file.FileId, Guid.NewGuid(), "草稿预览", ct);
        while (draft.ParseStatus is "PENDING" or "RUNNING")
        {
            await Task.Delay(100, ct);
            draft = await api.PreviewKnowledgeDraft(draft.VersionId, 0, ct);
        }
        Require(draft.ParseStatus == "PARSED" && draft.Chunks?.Length == 1, "draft parsed but not published");
        Require(draft.Chunks![0].Text.Contains("合成文字") && draft.Chunks[0].Locators.Single().Start == 1, "draft text and source line");
        Require((await api.KnowledgeDrafts(library.KbId, ct)).Single().VersionId == draft.VersionId, "draft list");
    }
    Console.WriteLine("Desktop client: upload, receipt renewal, verification and file list passed.");
    return;
}
if (args.Contains("--asr"))
{
    await VerifyTranscription(api, ct);
    return;
}
if (args.Contains("--asr-rebind"))
{
    await AsrRecoveryProbe.Run(api, ct);
    return;
}
if (args.Contains("--model"))
{
    await VerifyModel(api,ct);
    return;
}
if(args.Contains("--insight"))
{
    await VerifyInsight(api,args[2],ct);
    return;
}
if(args.Contains("--deep"))
{
    await VerifyInsight(api,args[2],ct,true);
    return;
}
var command = Guid.NewGuid();
var meeting = await api.Create(command, "测试恢复", ct);
Require((await api.Create(command, "测试恢复", ct)).MeetingId == meeting.MeetingId, "creation retry");
Require((await api.List(ct)).Any(row => row.MeetingId == meeting.MeetingId), "owned meeting list");

var transport = new LostReceipt(api, meeting.MeetingId);
var coordinator = new MeetingSync(transport, meeting.MeetingId);
var firstPass = new List<CloudEvent>();
using (var first = CancellationTokenSource.CreateLinkedTokenSource(ct))
{
    Require(coordinator.TryEnqueue("meeting.note", Note("已提交，回执丢失"), out var original), "queue original");
    var work = coordinator.Run(page => firstPass.AddRange(page), _ => { }, first.Token);
    await transport.Dropped.Task.WaitAsync(ct);
    Require(coordinator.TryEnqueue("meeting.note", Note("离线期间新增"), out var second), "queue offline event");
    await transport.Interleave(ct);
    first.Cancel();
    await Stop(work);

    using var retry = CancellationTokenSource.CreateLinkedTokenSource(ct);
    var recovered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var retried = coordinator.Run(page =>
    {
        firstPass.AddRange(page);
        if (firstPass.Count == 4) recovered.TrySetResult();
    }, _ => { }, retry.Token);
    await recovered.Task.WaitAsync(ct);
    Require(coordinator.Pending == 0, "only confirmed records leave queue");
    Require(firstPass.Select(e => e.EventSeq).SequenceEqual(new[] { "1", "2", "3", "4" }), "no skipped intervening event");
    Require(firstPass[1].EventId == original && firstPass[3].EventId == second, "stable event IDs");
    Require(transport.BatchSizes.SequenceEqual(new[] { 1, 1, 1 }), "same in-flight batch did not grow");
    retry.Cancel();
    await Stop(retried);
}

using (var restart = CancellationTokenSource.CreateLinkedTokenSource(ct))
{
    var fresh = new MeetingSync(api, meeting.MeetingId);
    var recovered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var confirmed = new List<CloudEvent>();
    var worker = fresh.Run(page => { confirmed.AddRange(page); if (confirmed.Count == 4) recovered.TrySetResult(); }, _ => { }, restart.Token);
    await recovered.Task.WaitAsync(ct);
    Require(confirmed.SequenceEqual(firstPass, new EventIdentity()), "fresh process reconstructs only committed records");
    restart.Cancel();
    await Stop(worker);
}

using (var auto = CancellationTokenSource.CreateLinkedTokenSource(ct))
{
    var disconnected = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var recovered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var producer = Guid.NewGuid();
    await api.Append(meeting.MeetingId, Enumerable.Range(1, 35).Select(n =>
        new MeetingEvent(Guid.NewGuid(), meeting.MeetingId, producer, "1", n.ToString(System.Globalization.CultureInfo.InvariantCulture),
            "meeting.note", Note("云端补拉分页"))).ToArray(), ct);
    var coordinator2 = new MeetingSync(new TimeoutOnce(api), meeting.MeetingId);
    var observed = new List<CloudEvent>();
    Require(coordinator2.TryEnqueue("meeting.note", Note("自动重试"), out var timedOut), "queue for timeout");
    var worker = coordinator2.Run(page =>
    {
        observed.AddRange(page);
    }, status =>
    {
        if (status.Contains("正在重连")) disconnected.TrySetResult();
        if (coordinator2.Cursor == 40 && coordinator2.Pending == 0) recovered.TrySetResult();
    }, auto.Token);
    await disconnected.Task.WaitAsync(ct);
    await recovered.Task.WaitAsync(ct);
    Require(observed.Select(e => ulong.Parse(e.EventSeq)).SequenceEqual(Enumerable.Range(1, 40).Select(n => (ulong)n)),
        "automatic recovery reads across page boundaries");
    Require(observed[^1].EventId == timedOut && coordinator2.Pending == 0, "automatic retry returns the original receipt");
    auto.Cancel();
    await Stop(worker);
}
Console.WriteLine("Desktop sync passed: lost receipt, same batch replay, intervening device event, cloud-only recovery.");

static void Require(bool result, string context)
{
    if (!result) throw new InvalidOperationException(context);
}
static JsonElement Note(string text) => JsonSerializer.SerializeToElement(new { text });
static async Task Stop(Task worker)
{
    try { await worker; }
    catch (OperationCanceledException) { }
}
static async Task VerifyTranscription(MeetingApi api, CancellationToken ct)
{
    var meeting = await api.Create(Guid.NewGuid(), "转写探针", ct);
    var sync = new MeetingSync(api, meeting.MeetingId);
    var all = new List<CloudEvent>();
    var confirmed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    using var loop = CancellationTokenSource.CreateLinkedTokenSource(ct);
    var worker = sync.Run(page =>
    {
        all.AddRange(page);
        if (all.Count == 5) confirmed.TrySetResult();
    }, _ => { }, loop.Token);
    try
    {
        async Task OpenTrack(string track, long start)
        {
            await using var socket = new AsrSocket();
            await socket.Open(api, meeting.MeetingId, track, 1, (update, token) =>
            {
                if (update.Final)
                {
                    Require(sync.TryEnqueue(update.Revision == 1 ? "transcript.final" : "transcript.revision",
                        JsonSerializer.SerializeToElement(new
                        {
                            segment_id = update.SegmentId, revision = update.Revision, source = update.TrackId,
                            start_ms = update.StartMs, end_ms = update.EndMs, text = update.Text
                        }), out _), "enqueue final or revision");
                }
                return ValueTask.CompletedTask;
            }, ct);
            await socket.Send(start, new byte[3200], ct);
            await socket.Finish(ct);
        }
        await Task.WhenAll(OpenTrack("local_mic", 800), OpenTrack("remote_app", 1600));
        await confirmed.Task.WaitAsync(ct);
        foreach (var track in new[] { "local_mic", "remote_app" })
        {
            var group = all.Where(e => e.Kind.StartsWith("transcript.", StringComparison.Ordinal) &&
                e.Payload.GetProperty("source").GetString() == track).ToArray();
            Require(group.Select(e => e.Kind).SequenceEqual(new[] { "transcript.final", "transcript.revision" }), "one final and one revision per track");
            Require(group[0].Payload.GetProperty("segment_id").GetString() == group[1].Payload.GetProperty("segment_id").GetString(), "stable segment ID");
            var start = track == "local_mic" ? 800 : 1600;
            Require(group[1].Payload.GetProperty("start_ms").GetInt64() == start, "provider timestamps map to meeting clock");
        }
        Console.WriteLine("Desktop ASR passed: two tracks, stable revisions, durable transcripts replayed.");
    }
    finally { loop.Cancel(); await Stop(worker); }
}
static async Task VerifyModel(MeetingApi api,CancellationToken ct)
{
    var meeting=await api.Create(Guid.NewGuid(),"网关联调",ct);
    var producer=Guid.NewGuid();
    var segment=Guid.NewGuid();
    var evidence=new MeetingQuestion();
    var eventPayload=JsonSerializer.SerializeToElement(new
    { segment_id=segment, revision=1, source="local_mic", start_ms=0, end_ms=1500, text="会议决定明天汇总。" });
    await api.Append(meeting.MeetingId,[new MeetingEvent(Guid.NewGuid(),meeting.MeetingId,producer,"1","1","transcript.final",eventPayload)],ct);
    var page=await api.Pull(meeting.MeetingId,0,ct);
    foreach(var e in page.Events) evidence.Apply(e);
    var snapshot=evidence.Snapshot();
    Require(snapshot.Length==1 && snapshot[0].Id==segment,"uses durable transcript");
    var owner=Guid.NewGuid();
    var lease=await api.AcquireAnalysis(meeting.MeetingId,owner,ct);
    try
    {
        var answer=await api.Analyze(meeting.MeetingId,owner,lease.Epoch,Guid.NewGuid(),MeetingQuestion.Prompt("决定是什么？",snapshot),ct);
        var draft=MeetingQuestion.Parse(answer.Text,snapshot);
        Require(draft.Refs.Single().Id==segment && answer.Usage.TotalTokens==150,"reference and recorded usage");
        var amended=JsonSerializer.SerializeToElement(new { segment_id=segment,revision=2,source="local_mic",start_ms=0,end_ms=1500,text="会议改为下周汇总。" });
        await api.Append(meeting.MeetingId,[new MeetingEvent(Guid.NewGuid(),meeting.MeetingId,producer,"1","2","transcript.revision",amended)],ct);
        foreach(var e in (await api.Pull(meeting.MeetingId,2,ct)).Events)evidence.Apply(e);
        Require(!evidence.StillCurrent(snapshot),"revision invalidates old draft");
    }
    finally{await api.ReleaseAnalysis(meeting.MeetingId,owner,lease.Epoch,ct);}
    var other=Guid.NewGuid();
    var replacement=await api.AcquireAnalysis(meeting.MeetingId,other,ct);
    Require(ulong.Parse(replacement.Epoch)>ulong.Parse(lease.Epoch),"lease epoch increases on takeover");
    try
    {
        try
        {
            await api.Analyze(meeting.MeetingId,owner,lease.Epoch,Guid.NewGuid(),MeetingQuestion.Prompt("旧租约",snapshot),ct);
            throw new InvalidOperationException("old lease should be fenced");
        }
        catch(CloudError e) when(e.Status==System.Net.HttpStatusCode.Conflict){}
    }
    finally{await api.ReleaseAnalysis(meeting.MeetingId,other,replacement.Epoch,ct);}
    Console.WriteLine("Desktop model passed: durable transcript, referenced draft, usage, revision invalidation and lease fencing.");
}
static async Task VerifyInsight(MeetingApi api,string workspace,CancellationToken ct,bool deep=false)
{
    var meeting=await api.Create(Guid.NewGuid(),"自动建议联调",ct);
    var owner=Guid.NewGuid();
    var lease=await api.AcquireAnalysis(meeting.MeetingId,owner,ct);
    var segment=Guid.NewGuid();
    var producer=Guid.NewGuid();
    await using var host=new AgentProcess(workspace);
    var first=new TaskCompletionSource<(Guid Task,InsightDraft Draft)>(TaskCreationOptions.RunContinuationsAsynchronously);
    var second=new TaskCompletionSource<(Guid Task,InsightDraft Draft)>(TaskCreationOptions.RunContinuationsAsynchronously);
    var calls=0;
    host.Message+= message => { _=Handle(message); };
    async Task Handle(JsonElement message)
    {
        try
        {
            var body=message.GetProperty("payload");
            switch(message.GetProperty("type").GetString())
            {
                case "analysis.gateway.request":
                    Interlocked.Increment(ref calls);
                    var id=body.GetProperty("taskId").GetGuid();
                    var refs=body.GetProperty("sourceRefs").Deserialize<QuestionRef[]>(MeetingApi.Json)!;
                    var focus=body.TryGetProperty("kind",out var lane)&&lane.GetString()=="deep"?body.GetProperty("focus").GetString():null;
                    var answer=await api.GenerateInsight(meeting.MeetingId,owner,lease.Epoch,id,refs,ct,focus);
                    await host.Send(meeting.MeetingId,"analysis.gateway.reply",new
                    {
                        taskId=id,ok=true,text=answer.Text,
                        usage=new {prompt_tokens=answer.Usage.PromptTokens,completion_tokens=answer.Usage.CompletionTokens,total_tokens=answer.Usage.TotalTokens}
                    },ct);
                    break;
                case "analysis.outcome" when body.GetProperty("state").GetString()=="SUCCEEDED":
                    var value=body.GetProperty("result").Deserialize<InsightDraft>(MeetingApi.Json)!;
                    var outcome=(Guid.Parse(message.GetProperty("request_id").GetString()!),value);
                    if(!first.TrySetResult(outcome))second.TrySetResult(outcome);
                    break;
                case "analysis.outcome" when body.GetProperty("state").GetString()=="FAILED":
                    throw new InvalidOperationException("agent analysis failed");
            }
        }
        catch(Exception error){first.TrySetException(error);second.TrySetException(error);}
    }
    async Task Store(int revision,string text)
    {
        var payload=JsonSerializer.SerializeToElement(new
        {segment_id=segment,revision,source="local_mic",start_ms=100,end_ms=300,text});
        await api.Append(meeting.MeetingId,[new(Guid.NewGuid(),meeting.MeetingId,producer,"1",revision.ToString(),
            revision==1?"transcript.final":"transcript.revision",payload)],ct);
    }
    async Task Run(CloudEvent e)
    {
        if(!deep){await host.Send(meeting.MeetingId,"transcript.confirmed",e.Payload,ct);return;}
        var props=e.Payload.EnumerateObject().ToDictionary(p=>p.Name,p=>(object)p.Value.Clone());
        props["replay"]=true;
        await host.Send(meeting.MeetingId,"transcript.confirmed",props,ct);
        await host.Send(meeting.MeetingId,"analysis.deep",new {focus="比较方案并梳理决策和行动"},ct);
    }
    try
    {
        await host.ConnectAsync();
        await host.Send(meeting.MeetingId,"session.start",new {},ct);
        await host.Send(meeting.MeetingId,"analysis.enable",new {quick=!deep},ct);
        if(deep)
        {
            await Store(1,"风险：交付日期还未确认。");
            var durable=(await api.Pull(meeting.MeetingId,0,ct)).Events.Single(e=>e.Kind=="transcript.final");
            var replay=durable.Payload.EnumerateObject().ToDictionary(p=>p.Name,p=>(object)p.Value.Clone());
            replay["replay"]=true;
            await host.Send(meeting.MeetingId,"transcript.confirmed",replay,ct);
        }
        else await host.Send(meeting.MeetingId,"transcript.confirmed",new
            {segment_id=Guid.NewGuid(),revision=1,source="local_mic",start_ms=0,end_ms=10,text="旧历史有风险？",replay=true},ct);
        await Task.Delay(1200,ct);
        Require(Volatile.Read(ref calls)==0,"historical replay cannot launch analysis");
        if(!deep)await Store(1,"风险：交付日期还未确认。");
        var original=(await api.Pull(meeting.MeetingId,0,ct)).Events.Single(e=>e.Kind=="transcript.final");
        await Run(original);
        var stale=await first.Task.WaitAsync(ct);
        await Store(2,"风险：审批日期还未确认。");
        try
        {
            await api.PublishInsight(meeting.MeetingId,owner,lease.Epoch,stale.Task,stale.Draft,ct);
            throw new InvalidOperationException("old citation should be rejected");
        }
        catch(CloudError e) when(e.Message=="INSIGHT_STALE"){}
        var revised=(await api.Pull(meeting.MeetingId,2,ct)).Events.Single(e=>e.Kind=="transcript.revision");
        await Run(revised);
        var draft=await second.Task.WaitAsync(ct);
        try
        {
            await api.PublishInsight(meeting.MeetingId,owner,lease.Epoch,draft.Task,draft.Draft with {Text="伪造替换"},ct);
            throw new InvalidOperationException("altered draft should be rejected");
        }
        catch(CloudError e) when(e.Message=="INSIGHT_RECEIPT_MISMATCH"){}
        var saved=await api.PublishInsight(meeting.MeetingId,owner,lease.Epoch,draft.Task,draft.Draft,ct);
        Require(saved==await api.PublishInsight(meeting.MeetingId,owner,lease.Epoch,draft.Task,draft.Draft,ct),"idempotent publication");
        var final=(await api.Pull(meeting.MeetingId,3,ct)).Events.Single(e=>e.Kind=="insight.published");
        Require(final.EventSeq==saved.EventSeq && final.Payload.GetProperty("text").GetString()==draft.Draft.Text,"replays official suggestion");
        if(deep)
        {
            Require(draft.Draft.Items?.Length==3,"decision and action candidates");
            var decision=new ConfirmInsightItem(Guid.NewGuid(),saved.EventId,saved.EventSeq,"0",0,"选择方案 B。",null,null);
            var action=new ConfirmInsightItem(Guid.NewGuid(),saved.EventId,saved.EventSeq,"0",1,"整理反馈发到会议群。","主持人","周五前");
            var firstAck=await api.ConfirmItem(meeting.MeetingId,"decision",decision,ct);
            Require(firstAck==await api.ConfirmItem(meeting.MeetingId,"decision",decision,ct),"confirmation retry");
            var actionAck=await api.ConfirmItem(meeting.MeetingId,"action",action,ct);
            try{await api.ConfirmItem(meeting.MeetingId,"decision",decision with {CommandId=Guid.NewGuid()},ct);throw new InvalidOperationException("candidate confirmed twice");}
            catch(CloudError err) when(err.Message=="ITEM_ALREADY_CONFIRMED"){}
            await Store(3,"风险：审批日期变更。");
            try{await api.ConfirmItem(meeting.MeetingId,"action",action with {CommandId=Guid.NewGuid(),ItemIndex=2},ct);throw new InvalidOperationException("stale candidate confirmed");}
            catch(CloudError err) when(err.Message=="INSIGHT_STALE"){}
            var confirmed=(await api.Pull(meeting.MeetingId,ulong.Parse(saved.EventSeq),ct)).Events;
            var copied=confirmed.Single(e=>e.EventId==actionAck.EventId).Payload;
            Require(copied.GetProperty("text").GetString()==action.Text&&copied.GetProperty("ownerText").GetString()==action.OwnerText&&
                copied.GetProperty("refs")[0].GetProperty("revision").GetInt32()==2,"confirmed edit and immutable source snapshot");
            Console.WriteLine("Deep review passed: real Pi queue, edited decisions/actions, stable confirmation retries, stale candidate denied.");
        }
        Console.WriteLine("Pi/IPC passed: history does not trigger, approved suggestion persists, stale and modified drafts denied.");
    }
    finally{await api.ReleaseAnalysis(meeting.MeetingId,owner,lease.Epoch,ct);}
}

sealed record Login(string Email, string Password);
sealed class EventIdentity : IEqualityComparer<CloudEvent>
{
    public bool Equals(CloudEvent? a, CloudEvent? b) => a?.EventId == b?.EventId && a?.EventSeq == b?.EventSeq;
    public int GetHashCode(CloudEvent e) => e.EventId.GetHashCode();
}
sealed class LostReceipt(MeetingApi api, Guid meetingId) : IMeetingTransport
{
    public readonly TaskCompletionSource Dropped = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public readonly List<int> BatchSizes = [];
    public Task<EventPage> Pull(Guid id, ulong after, CancellationToken ct) => api.Pull(id, after, ct);
    public async Task<EventAck[]> Append(Guid id, IReadOnlyList<MeetingEvent> events, CancellationToken ct)
    {
        BatchSizes.Add(events.Count);
        var acks = await api.Append(id, events, ct);
        if (BatchSizes.Count != 1) return acks;
        Dropped.SetResult();
        await Task.Delay(Timeout.Infinite, ct);
        throw new InvalidOperationException();
    }
    public async Task Interleave(CancellationToken ct) => await api.Append(meetingId,
        [new MeetingEvent(Guid.NewGuid(), meetingId, Guid.NewGuid(), "1", "1", "meeting.note",
            JsonSerializer.SerializeToElement(new { text = "同一账号另一设备的确认记录" }))], ct);
}
sealed class TimeoutOnce(MeetingApi api) : IMeetingTransport
{
    private bool _lost;
    public Task<EventPage> Pull(Guid id, ulong after, CancellationToken ct) => api.Pull(id, after, ct);
    public async Task<EventAck[]> Append(Guid id, IReadOnlyList<MeetingEvent> events, CancellationToken ct)
    {
        var acks = await api.Append(id, events, ct);
        if (_lost) return acks;
        _lost = true;
        throw new TimeoutException();
    }
}
