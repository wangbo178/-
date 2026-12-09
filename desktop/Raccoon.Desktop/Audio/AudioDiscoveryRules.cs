using System.IO;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Raccoon.Desktop.Audio;

internal sealed record DiscoveryRule(string[] Executables, string[] Publishers);
internal sealed record AudioDiscoverySnapshot(int Revision, Guid ReleaseId, Dictionary<string, DiscoveryRule> Apps);

internal sealed class AudioDiscoveryRules
{
    private sealed record BaselineRule(string Label, string[] Executables, string[] Publishers);
    private static readonly IReadOnlyDictionary<string, BaselineRule> Baseline = ReadBaseline();
    private readonly Dictionary<string, BoundRule> _byName;
    internal Guid ReleaseId { get; }

    internal sealed record BoundRule(string Id, string Label, string[] OriginalNames, string[] Publishers)
    {
        internal bool Accepts(string exe, string? publisher, string? originalFilename)
        {
            if (publisher is null || !Publishers.Contains(publisher, StringComparer.Ordinal)) return false;
            if (OriginalNames.Contains(exe, StringComparer.OrdinalIgnoreCase)) return true;
            // An alias must identify the built-in product executable in its signed version resource.
            return !string.IsNullOrEmpty(originalFilename) && Path.GetFileName(originalFilename) == originalFilename &&
                Path.GetExtension(originalFilename).Equals(".exe", StringComparison.OrdinalIgnoreCase) &&
                OriginalNames.Contains(Path.GetFileNameWithoutExtension(originalFilename), StringComparer.OrdinalIgnoreCase);
        }
    }

    private AudioDiscoveryRules(Dictionary<string, BoundRule> byName, Guid releaseId) => (_byName, ReleaseId) = (byName, releaseId);
    internal static AudioDiscoveryRules BuiltIn { get; } = Load(Baseline.ToDictionary(x => x.Key,
        x => new DiscoveryRule(x.Value.Executables, x.Value.Publishers)), Guid.Empty);
    internal static AudioDiscoveryRules FromCloud(AudioDiscoverySnapshot snapshot)
    {
        if (snapshot is not { Revision: 1, Apps: not null } || snapshot.ReleaseId == Guid.Empty) throw Invalid();
        return Load(snapshot.Apps, snapshot.ReleaseId);
    }
    internal BoundRule? Find(string exe) => _byName.GetValueOrDefault(exe);

    private static AudioDiscoveryRules Load(Dictionary<string, DiscoveryRule> apps, Guid releaseId)
    {
        var names = new Dictionary<string, BoundRule>(StringComparer.OrdinalIgnoreCase);
        foreach (var (id, rule) in apps)
        {
            if (!Baseline.TryGetValue(id, out var approved) || rule?.Executables is not { Length: >= 1 and <= 8 } ||
                rule.Publishers is not { Length: >= 1 } ||
                rule.Publishers.Distinct(StringComparer.Ordinal).Count() != rule.Publishers.Length ||
                rule.Publishers.Any(p => !approved.Publishers.Contains(p, StringComparer.Ordinal))) throw Invalid();
            var bound = new BoundRule(id, approved.Label, approved.Executables, rule.Publishers.ToArray());
            foreach (var name in rule.Executables)
            {
                if (name is not { Length: >= 1 and <= 48 } || name.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '_' and not '-') ||
                    !names.TryAdd(name, bound)) throw Invalid();
            }
        }
        return new(names, releaseId);
    }

    private static IReadOnlyDictionary<string, BaselineRule> ReadBaseline()
    {
        using var stream = typeof(AudioDiscoveryRules).Assembly.GetManifestResourceStream("Raccoon.WindowsAudioDiscovery.json");
        return JsonSerializer.Deserialize<Dictionary<string, BaselineRule>>(stream ?? throw Invalid(),
            new JsonSerializerOptions(JsonSerializerDefaults.Web) { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow }) ?? throw Invalid();
    }
    private static InvalidDataException Invalid() => new("会议软件识别规则无效");
}
