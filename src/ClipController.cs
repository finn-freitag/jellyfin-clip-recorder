using System.ComponentModel.DataAnnotations;
using System.Security.Claims;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.ClipRecorder;

public class CreateClipDto
{
    [Required]
    public Guid ItemId { get; set; }

    public string? MediaSourceId { get; set; }

    public int? AudioStreamIndex { get; set; }

    public long StartTicks { get; set; }

    public long EndTicks { get; set; }

    /// <summary>Containers usually run in UTC, so the browser tells us its time zone.</summary>
    [Range(-840, 840)]
    public int UtcOffsetMinutes { get; set; }
}

public record UpdateClipDto(long StartTicks, long EndTicks);

public record StartExportDto(IReadOnlyList<Guid> ClipIds);

/// <param name="Available">False if the movie is no longer in the library.</param>
/// <param name="RunTimeTicks">Length of the movie.</param>
public record ClipDto(
    Guid Id,
    Guid ItemId,
    string? MediaSourceId,
    int? AudioStreamIndex,
    string Title,
    long StartTicks,
    long EndTicks,
    DateTimeOffset Created,
    long? RunTimeTicks,
    bool Available,
    bool CanEdit);

public record ExportDto(Guid Id, string State, double Progress, int Total, int Failed, string FileName);

public record StatusDto(bool CanRecord, string ShortcutKey, int MaxClipMinutes);

[ApiController]
[Authorize]
[Route("ClipRecorder")]
public class ClipController(
    ClipStore store,
    ExportService exports,
    ThumbnailService thumbnails,
    ILibraryManager libraryManager,
    IMediaSourceManager mediaSourceManager) : ControllerBase
{
    private static readonly Dictionary<string, string> _webFiles = new()
    {
        ["client.js"] = "text/javascript; charset=utf-8",
        ["clips.js"] = "text/javascript; charset=utf-8",
        ["clips.css"] = "text/css; charset=utf-8",
        ["hls.light.min.js"] = "text/javascript; charset=utf-8",
    };

    private bool IsAdmin => User.IsInRole("Administrator");

    private bool CanRecord => !Plugin.Config.AdminsOnly || IsAdmin;

    /// <summary>Gets the current user. Empty for API keys, which have full access.</summary>
    private Guid UserId => Guid.TryParse(User.FindFirstValue("Jellyfin-UserId"), out var id) ? id : Guid.Empty;

    [HttpGet("Web/{name}")]
    [AllowAnonymous]
    public ActionResult GetWebFile([FromRoute] string name)
        => _webFiles.TryGetValue(name, out var type)
            ? File(typeof(Plugin).Assembly.GetManifestResourceStream("Jellyfin.Plugin.ClipRecorder.Web." + name)!, type)
            : NotFound();

    [HttpGet("Status")]
    public ActionResult<StatusDto> GetStatus()
        => new StatusDto(CanRecord, Plugin.Config.ShortcutKey, Plugin.Config.MaxClipMinutes);

    /// <summary>Gets all clips of movies the user has access to, newest first.</summary>
    [HttpGet("Clips")]
    public ActionResult<IEnumerable<ClipDto>> GetClips()
        => store.GetAll().Where(CanSee).OrderByDescending(c => c.Created).Select(ToDto).ToList();

    [HttpPost("Clips")]
    public ActionResult<ClipDto> CreateClip([FromBody, Required] CreateClipDto request)
    {
        if (!CanRecord)
        {
            return Forbid();
        }

        // Also checks the access to the library.
        var item = libraryManager.GetItemById<Video>(request.ItemId, UserId);
        if (item is null)
        {
            return NotFound();
        }

        var clip = new Clip
        {
            UserId = UserId,
            ItemId = item.Id,
            MediaSourceId = request.MediaSourceId,
            AudioStreamIndex = request.AudioStreamIndex,
            Title = GetTitle(item),
            StartTicks = request.StartTicks,
            EndTicks = request.EndTicks,
            Created = DateTimeOffset.UtcNow.ToOffset(TimeSpan.FromMinutes(request.UtcOffsetMinutes))
        };
        if (GetSource(clip) is null)
        {
            return BadRequestProblem("Clips can only be recorded from regular video files");
        }

        return SaveClip(clip, item);
    }

    [HttpPost("Clips/{id}")]
    public ActionResult<ClipDto> UpdateClip([FromRoute] Guid id, [FromBody, Required] UpdateClipDto request)
    {
        if (FindClip(id) is not { } clip)
        {
            return NotFound();
        }

        if (!CanEdit(clip))
        {
            return Forbid();
        }

        return libraryManager.GetItemById<Video>(clip.ItemId) is { } item
            ? SaveClip(clip with { StartTicks = request.StartTicks, EndTicks = request.EndTicks }, item)
            : BadRequestProblem("The movie of this clip is no longer available");
    }

    [HttpDelete("Clips/{id}")]
    public ActionResult DeleteClip([FromRoute] Guid id)
    {
        if (FindClip(id) is not { } clip)
        {
            return NotFound();
        }

        if (!CanEdit(clip))
        {
            return Forbid();
        }

        store.Delete(id);
        thumbnails.Delete(id);
        return NoContent();
    }

    [HttpGet("Clips/{id}/Thumbnail")]
    public async Task<ActionResult> GetThumbnail([FromRoute] Guid id, CancellationToken cancellationToken)
    {
        if (FindClip(id) is not { } clip || GetSource(clip) is not { } source)
        {
            return NotFound();
        }

        // The URL contains the begin of the clip, so it changes together with the picture.
        Response.Headers.CacheControl = "private, max-age=604800";
        return PhysicalFile(await thumbnails.GetAsync(clip, source, cancellationToken).ConfigureAwait(false), "image/jpeg");
    }

    [HttpPost("Exports")]
    public ActionResult<ExportDto> StartExport([FromBody, Required] StartExportDto request)
    {
        var clips = request.ClipIds.Distinct()
            .Select(FindClip)
            .OfType<Clip>()
            .Select(c => (Clip: c, Source: GetSource(c)!))
            .Where(c => c.Source is not null)
            .ToList();
        return clips.Count == 0
            ? BadRequestProblem("The movie of this clip is no longer available")
            : ToDto(exports.Start(UserId, clips));
    }

    [HttpGet("Exports/{id}")]
    public ActionResult<ExportDto> GetExport([FromRoute] Guid id)
        => FindExport(id) is { } job ? ToDto(job) : NotFound();

    [HttpGet("Exports/{id}/File")]
    public ActionResult GetExportFile([FromRoute] Guid id)
        => FindExport(id) is { State: ExportState.Done } job
            ? PhysicalFile(job.FilePath, job.FileName.EndsWith(".zip", StringComparison.Ordinal) ? "application/zip" : "video/mp4", job.FileName, true)
            : NotFound();

    /// <summary>Cancels a running export or deletes a finished one.</summary>
    [HttpDelete("Exports/{id}")]
    public ActionResult DeleteExport([FromRoute] Guid id)
    {
        if (FindExport(id) is not { } job)
        {
            return NotFound();
        }

        job.Cancellation.Cancel();
        return NoContent();
    }

    private static string GetTitle(Video item) => item switch
    {
        Episode e => $"{e.SeriesName} S{e.ParentIndexNumber:00}E{e.IndexNumber:00} - {e.Name}",
        { ProductionYear: { } year } when !item.Name.EndsWith($"({year})", StringComparison.Ordinal) => $"{item.Name} ({year})",
        _ => item.Name
    };

    private static ExportDto ToDto(ExportJob job) => new(job.Id, job.State.ToString(), job.Progress, job.Total, job.Failed, job.FileName);

    private ActionResult BadRequestProblem(string message) => Problem(message, statusCode: StatusCodes.Status400BadRequest);

    private ExportJob? FindExport(Guid id) => exports.Get(id) is { } job && job.UserId == UserId ? job : null;

    private Clip? FindClip(Guid id) => store.Get(id) is { } clip && CanSee(clip) ? clip : null;

    private bool CanEdit(Clip clip) => IsAdmin || clip.UserId == UserId;

    /// <summary>Clips are shared, but never shown to someone who isn't allowed to see the movie.</summary>
    private bool CanSee(Clip clip)
        => libraryManager.GetItemById<Video>(clip.ItemId, UserId) is not null
            || (CanEdit(clip) && libraryManager.GetItemById(clip.ItemId) is null);

    private MediaSourceInfo? GetSource(Clip clip)
    {
        if (libraryManager.GetItemById<Video>(clip.ItemId) is not { } item)
        {
            return null;
        }

        var sources = mediaSourceManager.GetStaticMediaSources(item, false);
        var source = sources.FirstOrDefault(s => string.Equals(s.Id, clip.MediaSourceId, StringComparison.OrdinalIgnoreCase))
            ?? sources.FirstOrDefault();
        return source?.VideoStream is not null && (source.VideoType ?? VideoType.VideoFile) == VideoType.VideoFile ? source : null;
    }

    private ActionResult<ClipDto> SaveClip(Clip clip, Video item)
    {
        var start = Math.Max(0, clip.StartTicks);
        var end = Math.Min(clip.EndTicks, item.RunTimeTicks ?? long.MaxValue);
        if (end - start < TimeSpan.TicksPerMillisecond * 100)
        {
            return BadRequestProblem("The clip is too short");
        }

        // A bit of tolerance, the player stops a recording at the maximum only roughly.
        if (end - start > (Plugin.Config.MaxClipMinutes * TimeSpan.TicksPerMinute) + (2 * TimeSpan.TicksPerSecond))
        {
            return BadRequestProblem($"A clip can be {Plugin.Config.MaxClipMinutes} minutes long at most");
        }

        clip = clip with { StartTicks = start, EndTicks = end };
        store.Save(clip);
        return ToDto(clip);
    }

    private ClipDto ToDto(Clip clip)
    {
        var item = libraryManager.GetItemById<Video>(clip.ItemId);
        return new ClipDto(
            clip.Id,
            clip.ItemId,
            clip.MediaSourceId,
            clip.AudioStreamIndex,
            item is null ? clip.Title : GetTitle(item),
            clip.StartTicks,
            clip.EndTicks,
            clip.Created,
            item?.RunTimeTicks,
            item is not null,
            CanEdit(clip));
    }
}
