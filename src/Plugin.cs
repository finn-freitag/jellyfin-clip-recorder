using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.ClipRecorder;

public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>Key that starts/stops a recording in the player.</summary>
    public string ShortcutKey { get; set; } = "r";

    public int MaxClipMinutes { get; set; } = 10;

    /// <summary>Only administrators can record. Everyone can still watch and export the clips of movies they have access to.</summary>
    public bool AdminsOnly { get; set; }
}

public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer)
        : base(applicationPaths, xmlSerializer)
    {
        Instance = this;
    }

    public static Plugin? Instance { get; private set; }

    public static PluginConfiguration Config => Instance?.Configuration ?? new PluginConfiguration();

    public override string Name => "Clip Recorder";

    public override string Description => "Record clips of a movie from the video player.";

    public override Guid Id => Guid.Parse("7c1e9a53-4f0d-4b7e-9a35-2d8f6b1c0e47");

    public IEnumerable<PluginPageInfo> GetPages()
    {
        yield return new PluginPageInfo
        {
            Name = "ClipRecorder",
            EmbeddedResourcePath = "Jellyfin.Plugin.ClipRecorder.Web.config.html"
        };
    }
}

public class ServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        serviceCollection.AddSingleton<ClipStore>();
        serviceCollection.AddSingleton<FfmpegRunner>();
        serviceCollection.AddSingleton<ThumbnailService>();
        serviceCollection.AddSingleton<ExportService>();
        serviceCollection.AddSingleton<IStartupFilter, WebClientInjector>();
        serviceCollection.Configure<MvcOptions>(options => options.Filters.Add<ClipsViewFilter>());
    }
}
