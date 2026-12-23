using Jellyfin.Data.Enums;
using MediaBrowser.Controller;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Querying;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.Filters;

namespace Jellyfin.Plugin.ClipRecorder;

/// <summary>
/// Adds the "Clips" library to the list of libraries a user sees (home screen, menus). It exists only in this list.
/// Only web clients which run our script get it, others could not open it. The script identifies itself with a cookie.
/// </summary>
public class ClipsViewFilter(IServerApplicationHost applicationHost) : IResultFilter
{
    public const string CookieName = "clipRecorder";

    /// <summary>Id of the virtual library, also used in client.js.</summary>
    public static readonly Guid ViewId = Guid.Parse("c11b5c11-b5c1-4b5c-91b5-c11b5c11b5c1");

    public void OnResultExecuting(ResultExecutingContext context)
    {
        if (context.ActionDescriptor is ControllerActionDescriptor { ControllerName: "UserViews", ActionName: "GetUserViews" or "GetUserViewsLegacy" }
            && context.HttpContext.Request.Cookies.ContainsKey(CookieName)
            && context.Result is ObjectResult { Value: QueryResult<BaseItemDto> views } result)
        {
            var clips = new BaseItemDto
            {
                Id = ViewId,
                Name = "Clips",
                ServerId = applicationHost.SystemId,
                Type = BaseItemKind.CollectionFolder,

                // Gives it a fitting icon and no "Latest" row on the home screen.
                CollectionType = CollectionType.boxsets,
                IsFolder = true,
                ImageTags = new Dictionary<ImageType, string> { [ImageType.Primary] = "clips" },
                PrimaryImageAspectRatio = 16d / 9
            };
            result.Value = new QueryResult<BaseItemDto>([.. views.Items, clips]);
        }
    }

    public void OnResultExecuted(ResultExecutedContext context)
    {
    }
}
