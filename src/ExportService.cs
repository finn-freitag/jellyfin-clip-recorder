using System.Collections.Concurrent;
using System.Globalization;
using System.IO.Compression;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Model.Dto;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ClipRecorder;

public enum ExportState
{
    Running,
    Done,
    Failed
}

public sealed class ExportJob(Guid userId, int total, CancellationToken shutdown) : IDisposable
{
    public Guid Id { get; } = Guid.NewGuid();

    public Guid UserId { get; } = userId;

    public int Total { get; } = total;

    public int Failed { get; set; }

    /// <summary>From 0 to 1, over all clips.</summary>
    public double Progress { get; set; }

    public ExportState State { get; set; }

    /// <summary>Name of the download.</summary>
    public string FileName { get; set; } = string.Empty;

    public string FilePath { get; set; } = string.Empty;

    public CancellationTokenSource Cancellation { get; } = CancellationTokenSource.CreateLinkedTokenSource(shutdown);

    public void Dispose() => Cancellation.Dispose();
}

/// <summary>
/// Turns clips into files for downloading, one job at a time: a single clip becomes an MP4, several become a ZIP.
/// The files are temporary and deleted after an hour.
/// </summary>
public sealed class ExportService : IDisposable
{
    private static readonly TimeSpan _keepFor = TimeSpan.FromHours(1);

    private readonly ConcurrentDictionary<Guid, ExportJob> _jobs = new();
    private readonly SemaphoreSlim _slot = new(1, 1);
    private readonly CancellationTokenSource _shutdown = new();
    private readonly FfmpegRunner _ffmpeg;
    private readonly ILogger<ExportService> _logger;
    private readonly string _folder;

    public ExportService(IApplicationPaths paths, FfmpegRunner ffmpeg, ILogger<ExportService> logger)
    {
        _ffmpeg = ffmpeg;
        _logger = logger;
        _folder = Path.Combine(paths.CachePath, "clip-recorder-exports");

        // Left over from before a restart.
        DeleteFolder(_folder);
    }

    public ExportJob? Get(Guid id) => _jobs.GetValueOrDefault(id);

    public ExportJob Start(Guid userId, IReadOnlyList<(Clip Clip, MediaSourceInfo Source)> clips)
    {
        var job = new ExportJob(userId, clips.Count, _shutdown.Token);
        _jobs[job.Id] = job;
        _ = Task.Run(() => RunAsync(job, clips));
        return job;
    }

    public void Dispose() => _shutdown.Cancel();

    private async Task RunAsync(ExportJob job, IReadOnlyList<(Clip Clip, MediaSourceInfo Source)> clips)
    {
        var folder = Path.Combine(_folder, job.Id.ToString("N"));
        var token = job.Cancellation.Token;
        try
        {
            await _slot.WaitAsync(token).ConfigureAwait(false);
            try
            {
                Directory.CreateDirectory(folder);
                await CreateFilesAsync(job, clips, folder, token).ConfigureAwait(false);
                job.State = ExportState.Done;
            }
            finally
            {
                _slot.Release();
            }

            await Task.Delay(_keepFor, token).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            job.State = ExportState.Failed;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Export failed");
            job.State = ExportState.Failed;

            // Keep the job for a moment, so that the browser can see the result.
            await Task.Delay(TimeSpan.FromMinutes(1)).ConfigureAwait(false);
        }

        _jobs.TryRemove(job.Id, out _);
        DeleteFolder(folder);
        job.Dispose();
    }

    private async Task CreateFilesAsync(ExportJob job, IReadOnlyList<(Clip Clip, MediaSourceInfo Source)> clips, string folder, CancellationToken token)
    {
        var temp = Path.Combine(folder, "clip.mp4");
        if (clips.Count == 1)
        {
            await _ffmpeg.ExportAsync(clips[0].Clip, clips[0].Source, temp, p => job.Progress = p, token).ConfigureAwait(false);
            job.FileName = BaseName(clips[0].Clip.Created) + ".mp4";
            job.FilePath = temp;
            return;
        }

        var zipPath = Path.Combine(folder, "clips.zip");
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using (var zip = new ZipArchive(File.Create(zipPath), ZipArchiveMode.Create))
        {
            for (var i = 0; i < clips.Count; i++)
            {
                var (clip, source) = clips[i];
                var done = i;
                try
                {
                    await _ffmpeg.ExportAsync(clip, source, temp, p => job.Progress = (done + p) / clips.Count, token).ConfigureAwait(false);
                }
                catch (InvalidOperationException ex)
                {
                    // One broken movie must not cost the user all other clips.
                    _logger.LogError(ex, "Could not export clip {Id} of {Title}", clip.Id, clip.Title);
                    job.Failed++;
                    continue;
                }

                var baseName = BaseName(clip.Created);
                var name = baseName;
                for (var n = 2; !names.Add(name); n++)
                {
                    name = $"{baseName}_{n}";
                }

                // Video doesn't get smaller by compressing it again.
                var entry = zip.CreateEntry(name + ".mp4", CompressionLevel.NoCompression);
                entry.LastWriteTime = clip.Created;
                using var target = entry.Open();
                using var file = File.OpenRead(temp);
                await file.CopyToAsync(target, token).ConfigureAwait(false);
            }
        }

        File.Delete(temp);
        if (job.Failed == clips.Count)
        {
            throw new InvalidOperationException("None of the clips could be exported");
        }

        job.FileName = $"clips_{BaseName(DateTimeOffset.UtcNow.ToOffset(clips[0].Clip.Created.Offset))}.zip";
        job.FilePath = zipPath;
    }

    private static string BaseName(DateTimeOffset time) => time.ToString("yyyy-MM-dd_HH-mm-ss", CultureInfo.InvariantCulture);

    private void DeleteFolder(string folder)
    {
        try
        {
            if (Directory.Exists(folder))
            {
                Directory.Delete(folder, true);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "Could not delete {Folder}", folder);
        }
    }
}
