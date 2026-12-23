using System.Text.Json;
using MediaBrowser.Common.Configuration;

namespace Jellyfin.Plugin.ClipRecorder;

/// <summary>A clip is only a reference to a part of a movie. No video is stored.</summary>
public record Clip
{
    public Guid Id { get; init; } = Guid.NewGuid();

    /// <summary>The user who recorded the clip.</summary>
    public Guid UserId { get; init; }

    public Guid ItemId { get; init; }

    public string? MediaSourceId { get; init; }

    public int? AudioStreamIndex { get; init; }

    /// <summary>Title of the movie, to still recognize the clip if the movie is removed from the library.</summary>
    public string Title { get; init; } = string.Empty;

    public long StartTicks { get; init; }

    public long EndTicks { get; init; }

    /// <summary>When the clip was recorded, in the time zone of the viewer.</summary>
    public DateTimeOffset Created { get; init; }
}

/// <summary>Keeps the clips in a JSON file in the data folder of Jellyfin.</summary>
public class ClipStore(IApplicationPaths paths)
{
    private static readonly JsonSerializerOptions _json = new() { WriteIndented = true };

    private readonly string _file = Path.Combine(paths.DataPath, "clip-recorder.json");
    private readonly object _lock = new();
    private Dictionary<Guid, Clip>? _clips;

    public IReadOnlyList<Clip> GetAll()
    {
        lock (_lock)
        {
            return Load().Values.ToList();
        }
    }

    public Clip? Get(Guid id)
    {
        lock (_lock)
        {
            return Load().GetValueOrDefault(id);
        }
    }

    public void Save(Clip clip)
        => Change(clips => clips[clip.Id] = clip);

    public void Delete(Guid id)
        => Change(clips => clips.Remove(id));

    // Deliberately throws if the file is damaged: starting with an empty list would overwrite all clips.
    private Dictionary<Guid, Clip> Load()
        => _clips ??= File.Exists(_file)
            ? JsonSerializer.Deserialize<List<Clip>>(File.ReadAllText(_file), _json)!.ToDictionary(c => c.Id)
            : [];

    private void Change(Action<Dictionary<Guid, Clip>> change)
    {
        lock (_lock)
        {
            var changed = new Dictionary<Guid, Clip>(Load());
            change(changed);

            // Write to a second file first, so a crash can't leave half a file behind.
            var temp = _file + ".tmp";
            File.WriteAllText(temp, JsonSerializer.Serialize(changed.Values, _json));
            File.Move(temp, _file, true);
            _clips = changed;
        }
    }
}
