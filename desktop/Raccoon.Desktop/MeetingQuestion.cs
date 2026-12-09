using System.Globalization;
using System.IO;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Raccoon.Desktop;

internal sealed record QuestionEvidence(Guid Id, int Revision, ulong EventSeq, string Text,string Source,long Start,long End);
internal sealed record QuestionRef(Guid Id, int Revision);
internal sealed record QuestionDraft(string Text, QuestionRef[] Refs, Guid[]? KnowledgeRefs=null);

internal sealed class MeetingQuestion
{
    internal static JsonSerializerOptions Inline = new(MeetingApi.Json) { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private readonly Dictionary<Guid, QuestionEvidence> _current = new();

    internal void Clear() => _current.Clear();
    internal QuestionEvidence? Apply(CloudEvent e)
    {
        if (e.Kind is not ("transcript.final" or "transcript.revision") || e.Payload.ValueKind != JsonValueKind.Object ||
            !e.Payload.TryGetProperty("segment_id", out var segment) || !segment.TryGetGuid(out var id) ||
            !e.Payload.TryGetProperty("revision", out var revision) || !revision.TryGetInt32(out var ver) || ver <= 0 ||
            !e.Payload.TryGetProperty("text", out var text) || text.ValueKind!=JsonValueKind.String || text.GetString() is not { } words ||
            !e.Payload.TryGetProperty("source",out var source) || source.ValueKind!=JsonValueKind.String ||
            source.GetString() is not ("local_mic" or "remote_app" or "remote_device") ||
            !e.Payload.TryGetProperty("start_ms",out var first) || !first.TryGetInt64(out var start) ||
            !e.Payload.TryGetProperty("end_ms",out var last) || !last.TryGetInt64(out var end) ||
            !ulong.TryParse(e.EventSeq, NumberStyles.None, CultureInfo.InvariantCulture, out var seq)) return null;
        if (_current.TryGetValue(id,out var old) && old.Revision >= ver) return null;
        var next = new QuestionEvidence(id,ver,seq,words,source.GetString()!,start,end);
        _current[id] = next;
        if (_current.Count > 150) _current.Remove(_current.Values.MinBy(v => v.EventSeq)!.Id);
        return next;
    }
    internal QuestionEvidence[] Snapshot(int maxSegments=16,int maxBytes=11_000)
    {
        int used=0;
        var selected=new List<QuestionEvidence>();
        foreach (var evidence in _current.Values.OrderByDescending(e => e.EventSeq).Take(maxSegments))
        {
            var bytes=JsonSerializer.SerializeToUtf8Bytes(evidence.Text,Inline).Length;
            if (bytes>maxBytes-used) continue;
            used+=bytes;
            selected.Add(evidence);
        }
        selected.Reverse();
        return selected.ToArray();
    }
    internal bool StillCurrent(IEnumerable<QuestionEvidence> evidence) =>
        evidence.All(e => _current.TryGetValue(e.Id,out var row) && row.Revision == e.Revision);
    internal bool HasRefs(IEnumerable<QuestionRef> refs) =>
        refs.All(r=>_current.TryGetValue(r.Id,out var current)&&current.Revision==r.Revision);

    internal static string Prompt(string question,IReadOnlyList<QuestionEvidence> evidence,bool knowledge=false)
    {
        var segments=evidence.Select(piece=>new { id=piece.Id,revision=piece.Revision,text=piece.Text }).ToArray();
        if (knowledge) return JsonSerializer.Serialize(new { question,segments }, Inline);
        if (segments.Length==0) throw new InvalidOperationException("没有可用于分析的已保存转写");
        return "仅输出 JSON 对象，禁止 Markdown：{\"text\":\"回答\",\"refs\":[{\"id\":\"片段 ID\",\"revision\":1}]}。" +
            "有依据时引用材料对应的片段与版本。资料不足请回答“资料不足”，并将 refs 留空。\n" +
            JsonSerializer.Serialize(new { question,segments }, Inline);
    }
    internal static QuestionDraft Parse(string result, IReadOnlyList<QuestionEvidence> snapshot, IReadOnlyList<KnowledgeEvidence>? knowledge=null)
    {
        var draft=JsonSerializer.Deserialize<QuestionDraft>(result, MeetingApi.Json);
        if (draft is null || string.IsNullOrWhiteSpace(draft.Text) || draft.Text.Length>4000 || draft.Refs is null || draft.Refs.Length>16 ||
            (draft.KnowledgeRefs?.Length??0)>3 || (draft.KnowledgeRefs??[]).Distinct().Count()!=(draft.KnowledgeRefs?.Length??0) ||
            (draft.KnowledgeRefs??[]).Any(id=>knowledge?.Any(k=>k.ChunkId==id)!=true) ||
            draft.Refs.Length==0 && (draft.KnowledgeRefs?.Length??0)==0 && draft.Text.Trim()!="资料不足" ||
            draft.Refs.Any(r => r is null || !snapshot.Any(s => s.Id==r.Id && s.Revision==r.Revision)))
            throw new InvalidDataException("分析草稿引用无效");
        return draft;
    }
}
