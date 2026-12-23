using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ClipRecorder;

/// <summary>
/// Adds the player script to the web client while it is being served, so no file on disk is changed:
/// index.html gets a script tag, config.json lists the script as a web client plugin.
/// </summary>
public class WebClientInjector(ILogger<WebClientInjector> logger) : IStartupFilter
{
    private const string WebPluginName = "ClipRecorderPlugin";

    private static readonly string _tileImagePath = $"/Items/{ClipsViewFilter.ViewId:N}/Images/Primary";

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use(InvokeAsync);
        next(app);
    };

    private static string AddScriptTag(string html)
    {
        var version = typeof(Plugin).Assembly.GetName().Version;
        var tag = $"<script src=\"../ClipRecorder/Web/client.js?v={version}\"></script>";
        var head = html.IndexOf("</head>", StringComparison.OrdinalIgnoreCase);
        return head < 0 ? html : html.Insert(head, tag);
    }

    private static string AddWebPlugin(string json)
    {
        var root = JsonNode.Parse(json, null, new JsonDocumentOptions { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true });
        if (root?["plugins"] is not JsonArray plugins)
        {
            throw new InvalidDataException("config.json of the web client has no \"plugins\" list");
        }

        plugins.Add(WebPluginName);
        return root.ToJsonString();
    }

    private async Task InvokeAsync(HttpContext context, RequestDelegate next)
    {
        var path = context.Request.Path.Value ?? string.Empty;
        if (path.EndsWith(_tileImagePath, StringComparison.OrdinalIgnoreCase))
        {
            // The Clips library isn't a real item, so Jellyfin has no picture for it.
            context.Response.ContentType = "image/svg+xml";
            context.Response.Headers.CacheControl = "public, max-age=604800";
            await using var image = typeof(Plugin).Assembly.GetManifestResourceStream("Jellyfin.Plugin.ClipRecorder.Web.tile.svg")!;
            await image.CopyToAsync(context.Response.Body, context.RequestAborted).ConfigureAwait(false);
            return;
        }

        Func<string, string>? transform = null;
        if (HttpMethods.IsGet(context.Request.Method))
        {
            if (path.EndsWith("/web/", StringComparison.OrdinalIgnoreCase) || path.EndsWith("/web/index.html", StringComparison.OrdinalIgnoreCase))
            {
                transform = AddScriptTag;
            }
            else if (path.EndsWith("/web/config.json", StringComparison.OrdinalIgnoreCase))
            {
                transform = AddWebPlugin;
            }
        }

        if (transform is null)
        {
            await next(context).ConfigureAwait(false);
            return;
        }

        // Always get the complete, uncompressed file. A 304 could leave the browser with a copy without the script.
        foreach (var header in new[] { "Accept-Encoding", "If-None-Match", "If-Modified-Since", "Range" })
        {
            context.Request.Headers.Remove(header);
        }

        var response = context.Response;
        var originalBody = response.Body;
        using var buffer = new MemoryStream();
        response.Body = buffer;
        try
        {
            await next(context).ConfigureAwait(false);
        }
        finally
        {
            response.Body = originalBody;
        }

        var content = buffer.ToArray();
        if (response.StatusCode == StatusCodes.Status200OK)
        {
            try
            {
                using var reader = new StreamReader(new MemoryStream(content), Encoding.UTF8);
                content = Encoding.UTF8.GetBytes(transform(await reader.ReadToEndAsync().ConfigureAwait(false)));
                response.Headers.Remove("ETag");
                response.Headers.Remove("Last-Modified");
                response.Headers.CacheControl = "no-cache";
                response.ContentLength = content.Length;
            }
            catch (Exception ex) when (ex is JsonException or InvalidDataException or InvalidOperationException)
            {
                logger.LogError(ex, "Could not add the clip button to {Path}", path);
            }
        }

        if (content.Length > 0)
        {
            await response.Body.WriteAsync(content, context.RequestAborted).ConfigureAwait(false);
        }
    }
}
