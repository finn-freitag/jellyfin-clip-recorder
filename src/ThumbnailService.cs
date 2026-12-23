using MediaBrowser.Common.Configuration;
using MediaBrowser.Model.Dto;

namespace Jellyfin.Plugin.ClipRecorder;

/// <summary>Creates the preview pictures of the clips (their first frame) and keeps them in the cache folder.</summary>
public class ThumbnailService(IApplicationPaths paths, FfmpegRunner ffmpeg)
{
    private readonly string _folder = Path.Combine(paths.CachePath, "clip-recorder");
    private readonly SemaphoreSlim _slots = new(2, 2);

    public async Task<string> GetAsync(Clip clip, MediaSourceInfo source, CancellationToken cancellationToken)
    {
        var file = Path.Combine(_folder, $"{clip.Id:N}-{clip.StartTicks}.jpg");
        if (File.Exists(file))
        {
            return file;
        }

        await _slots.WaitAsync(cancellationToken).ConfigureAwait(false);
        var temp = Path.Combine(_folder, Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            if (!File.Exists(file))
            {
                // Also removes the picture of the previous begin of the clip.
                Delete(clip.Id);
                Directory.CreateDirectory(_folder);
                await ffmpeg.ExtractFrameAsync(source, clip.StartTicks, temp, cancellationToken).ConfigureAwait(false);
                File.Move(temp, file, true);
            }

            return file;
        }
        finally
        {
            File.Delete(temp);
            _slots.Release();
        }
    }

    public void Delete(Guid clipId)
    {
        if (Directory.Exists(_folder))
        {
            foreach (var file in Directory.EnumerateFiles(_folder, $"{clipId:N}-*.jpg"))
            {
                File.Delete(file);
            }
        }
    }
}
