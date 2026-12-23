using System.Diagnostics;
using System.Globalization;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.MediaInfo;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ClipRecorder;

/// <summary>Reads clips out of the original media files with the ffmpeg of Jellyfin.</summary>
public class FfmpegRunner(IMediaEncoder mediaEncoder, ILogger<FfmpegRunner> logger)
{
    /// <summary>Saves the clip as an MP4 that plays everywhere (H.264, AAC), cut exactly at both positions.</summary>
    /// <param name="progress">Receives values from 0 to 1.</param>
    public Task ExportAsync(Clip clip, MediaSourceInfo source, string outputFile, Action<double> progress, CancellationToken cancellationToken)
    {
        var video = source.VideoStream;
        var audio = source.MediaStreams.FirstOrDefault(s => s.Type == MediaStreamType.Audio && !s.IsExternal && s.Index == clip.AudioStreamIndex)
            ?? source.MediaStreams.FirstOrDefault(s => s.Type == MediaStreamType.Audio && !s.IsExternal);
        var duration = TimeSpan.FromTicks(clip.EndTicks - clip.StartTicks);

        List<string> args = [.. InputArguments(source, clip.StartTicks), "-t", Seconds(duration), "-map", MapArgument(source, video)];
        if (audio is not null)
        {
            args.AddRange(["-map", MapArgument(source, audio)]);
        }

        // H.264 with 4:2:0 needs even dimensions.
        var filters = PictureFilters(video).Append("scale=trunc(iw/2)*2:trunc(ih/2)*2");
        args.AddRange(
        [
            "-map_metadata", "-1", "-map_chapters", "-1", "-metadata", "title=" + clip.Title,
            "-vf", string.Join(',', filters),
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k", "-ac", "2",
            "-movflags", "+faststart", "-f", "mp4", "file:" + outputFile
        ]);

        return RunAsync(args, time => progress(Math.Clamp(time / duration, 0, 1)), cancellationToken);
    }

    public Task ExtractFrameAsync(MediaSourceInfo source, long ticks, string outputFile, CancellationToken cancellationToken)
    {
        var filters = PictureFilters(source.VideoStream).Append("scale=480:-2");
        return RunAsync(
            [
                .. InputArguments(source, ticks), "-map", MapArgument(source, source.VideoStream), "-frames:v", "1",
                "-vf", string.Join(',', filters), "-q:v", "4", "-f", "mjpeg", "file:" + outputFile
            ],
            _ => { },
            cancellationToken);
    }

    private static IEnumerable<string> InputArguments(MediaSourceInfo source, long startTicks) =>
    [
        "-ss", Seconds(TimeSpan.FromTicks(startTicks)),
        "-i", source.Protocol == MediaProtocol.File ? "file:" + source.Path : source.Path
    ];

    private static string MapArgument(MediaSourceInfo source, MediaStream stream)
        => "0:" + EncodingHelper.FindIndex(source.MediaStreams, stream).ToString(CultureInfo.InvariantCulture);

    private static IEnumerable<string> PictureFilters(MediaStream video)
    {
        if (video.IsInterlaced)
        {
            yield return "bwdif=mode=send_frame:deint=interlaced";
        }

        if (video.VideoRange == VideoRange.HDR)
        {
            // Without this HDR movies would turn into grey, washed-out clips.
            yield return "tonemapx=tonemap=bt2390:desat=0:peak=100:t=bt709:m=bt709:p=bt709:format=yuv420p";
        }
    }

    private static string Seconds(TimeSpan time) => time.TotalSeconds.ToString("0.000", CultureInfo.InvariantCulture);

    private async Task RunAsync(IEnumerable<string> args, Action<TimeSpan> onTime, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        using var process = new Process();
        process.StartInfo = new ProcessStartInfo(
            mediaEncoder.EncoderPath,
            [.. "-hide_banner -nostdin -loglevel error -nostats -progress pipe:1 -y".Split(' '), .. args])
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true
        };
        process.OutputDataReceived += (_, e) =>
        {
            if (e.Data?.StartsWith("out_time_us=", StringComparison.Ordinal) == true
                && long.TryParse(e.Data.AsSpan(12), CultureInfo.InvariantCulture, out var microseconds))
            {
                onTime(TimeSpan.FromMicroseconds(microseconds));
            }
        };
        process.Start();
        process.BeginOutputReadLine();
        using var kill = cancellationToken.Register(() =>
        {
            try
            {
                process.Kill();
            }
            catch (InvalidOperationException)
            {
                // Already exited.
            }
        });

        try
        {
            // Playback goes first.
            process.PriorityClass = ProcessPriorityClass.BelowNormal;
        }
        catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            logger.LogDebug(ex, "Could not lower the priority of ffmpeg");
        }

        var errors = await process.StandardError.ReadToEndAsync(CancellationToken.None).ConfigureAwait(false);
        await process.WaitForExitAsync(CancellationToken.None).ConfigureAwait(false);
        cancellationToken.ThrowIfCancellationRequested();
        if (process.ExitCode != 0)
        {
            throw new InvalidOperationException($"ffmpeg exited with code {process.ExitCode}: {errors}");
        }
    }
}
