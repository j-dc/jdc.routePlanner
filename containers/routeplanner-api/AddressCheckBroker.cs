using System.Net;
using System.Net.Sockets;
using System.Text.Json;

namespace RoutePlanner.Api;

public static class AddressCheckBroker
{
    private const string ContainerName = "jdc-route-planner-check-addresses-1";
    private const string GeometryContainerName = "jdc-route-planner-extract-osm-geometry-1";
    private const string RouteMapContainerName = "jdc-route-planner-render-route-maps-1";
    private const string JobFile = "/jobs/version";
    private const string GeometryVersionFile = "/jobs/geometry-version";
    private const string GeometryRequestFile = "/jobs/geometry-request.json";
    private const string GeometryRefreshFile = "/jobs/geometry-refresh.json";
    private const string RouteMapVersionFile = "/jobs/route-map-version";
    private const string RouteMapJobFile = "/jobs/route-map.json";
    private static readonly SemaphoreSlim Gate = new(1, 1);

    public static async Task RunAsync()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://0.0.0.0:8081");
        var app = builder.Build();
        using var docker = CreateDockerClient();

        app.MapGet("/health", () => Results.Ok());
        app.MapGet("/status/{version}", async (string version, CancellationToken cancellationToken) =>
        {
            if (!InputCsvStore.IsVersion(version)) return Results.NotFound();
            await Gate.WaitAsync(cancellationToken);
            try
            {
                var container = await InspectAsync(docker, ContainerName, "check-addresses", cancellationToken);
                var selectedVersion = File.Exists(JobFile) ? await File.ReadAllTextAsync(JobFile, cancellationToken) : "";
                var state = GetCheckState(container);
                if (selectedVersion != version)
                {
                    var geometry = await InspectAsync(docker, GeometryContainerName, "extract-osm-geometry", cancellationToken);
                    return Results.Ok(new { state = state == "running" || geometry.Running ? "busy" : "idle" });
                }
                if (state != "running") return Results.Ok(new { state });
                var request = await ReadGeometryRequestAsync(cancellationToken);
                var runId = request?.Version == version && request.PreviousCheckStartedAt != container.StartedAt
                    ? request.RunId : null;
                return Results.Ok(new { state, phase = "geocoding", runId });
            }
            catch (Exception exception) when (exception is HttpRequestException or IOException or JsonException or InvalidDataException or SocketException or UnauthorizedAccessException or TaskCanceledException)
            {
                return Results.Problem("The address-check container or Docker daemon is unavailable.", statusCode: 503);
            }
            finally
            {
                Gate.Release();
            }
        });

        app.MapPost("/start/{version}", async (string version, CancellationToken cancellationToken) =>
        {
            if (!InputCsvStore.IsVersion(version)) return Results.NotFound();
            await Gate.WaitAsync(cancellationToken);
            try
            {
                var container = await InspectAsync(docker, ContainerName, "check-addresses", cancellationToken);
                var geometry = await InspectAsync(docker, GeometryContainerName, "extract-osm-geometry", cancellationToken);
                if (container.Running || geometry.Running)
                    return Results.Conflict(new { detail = "An address check or geometry extraction is already running." });
                var temporaryPath = $"{JobFile}.{Guid.NewGuid():N}.tmp";
                try
                {
                    await File.WriteAllTextAsync(temporaryPath, version, cancellationToken);
                    File.Move(temporaryPath, JobFile, true);
                }
                finally
                {
                    if (File.Exists(temporaryPath)) File.Delete(temporaryPath);
                }
                await WriteAtomicallyAsync(GeometryRequestFile, new GeometryRequest(version, container.StartedAt, Guid.NewGuid().ToString("N")), cancellationToken);
                using var response = await docker.PostAsync($"/containers/{container.Id}/start", null, cancellationToken);
                response.EnsureSuccessStatusCode();
                return Results.Accepted(value: new { state = "running" });
            }
            catch (Exception exception) when (exception is HttpRequestException or IOException or JsonException or InvalidDataException or SocketException or UnauthorizedAccessException or TaskCanceledException)
            {
                return Results.Problem("The address-check container could not be started.", statusCode: 503);
            }
            finally
            {
                Gate.Release();
            }
        });
        app.MapGet("/geometry/status/{version}", async (string version, CancellationToken cancellationToken) =>
        {
            if (!InputCsvStore.IsVersion(version)) return Results.NotFound();
            await Gate.WaitAsync(cancellationToken);
            try
            {
                var check = await InspectAsync(docker, ContainerName, "check-addresses", cancellationToken);
                var geometry = await InspectAsync(docker, GeometryContainerName, "extract-osm-geometry", cancellationToken);
                var geometryVersion = File.Exists(GeometryVersionFile) ? await File.ReadAllTextAsync(GeometryVersionFile, cancellationToken) : "";
                if (geometry.Running) return Results.Ok(new { state = geometryVersion == version ? "running" : "busy" });
                if (check.Running) return Results.Ok(new { state = "busy" });
                var refresh = await ReadGeometryRefreshAsync(cancellationToken);
                if (refresh?.Version != version || geometryVersion != version) return Results.Ok(new { state = "idle" });
                return Results.Ok(new { state = geometry.StartedAt != refresh.PreviousGeometryStartedAt && geometry.Started && geometry.ExitCode == 0 ? "completed" : "failed" });
            }
            catch (Exception exception) when (exception is HttpRequestException or IOException or JsonException or InvalidDataException or SocketException or UnauthorizedAccessException or TaskCanceledException)
            {
                return Results.Problem("The geometry status is unavailable.", statusCode: 503);
            }
            finally
            {
                Gate.Release();
            }
        });
        app.MapPost("/geometry/start/{version}", async (string version, CancellationToken cancellationToken) =>
        {
            if (!InputCsvStore.IsVersion(version)) return Results.NotFound();
            await Gate.WaitAsync(cancellationToken);
            try
            {
                var check = await InspectAsync(docker, ContainerName, "check-addresses", cancellationToken);
                var geometry = await InspectAsync(docker, GeometryContainerName, "extract-osm-geometry", cancellationToken);
                if (check.Running || geometry.Running)
                    return Results.Conflict(new { detail = "An address check or geometry extraction is already running." });
                await WriteTextAtomicallyAsync(GeometryVersionFile, version, cancellationToken);
                await WriteAtomicallyAsync(GeometryRefreshFile, new GeometryRefresh(version, geometry.StartedAt), cancellationToken);
                using var response = await docker.PostAsync($"/containers/{geometry.Id}/start", null, cancellationToken);
                response.EnsureSuccessStatusCode();
                return Results.Accepted(value: new { state = "running" });
            }
            catch (Exception exception) when (exception is HttpRequestException or IOException or JsonException or InvalidDataException or SocketException or UnauthorizedAccessException or TaskCanceledException)
            {
                return Results.Problem("The geometry extraction could not be started.", statusCode: 503);
            }
            finally
            {
                Gate.Release();
            }
        });
        app.MapGet("/route-maps/status/{version}", async (string version, CancellationToken cancellationToken) =>
        {
            if (!InputCsvStore.IsVersion(version)) return Results.NotFound();
            await Gate.WaitAsync(cancellationToken);
            try
            {
                var container = await InspectAsync(docker, RouteMapContainerName, "render-route-maps", cancellationToken);
                var job = File.Exists(RouteMapJobFile)
                    ? JsonSerializer.Deserialize<RouteMapJob>(await File.ReadAllTextAsync(RouteMapJobFile, cancellationToken))
                    : null;
                if (container.Running) return Results.Ok(new { state = job?.Version == version ? "running" : "busy" });
                if (job?.Version != version) return Results.Ok(new { state = "idle" });
                return Results.Ok(new { state = container.Started && container.StartedAt != job.PreviousStartedAt && container.ExitCode == 0 ? "completed" : "failed" });
            }
            catch (Exception exception) when (exception is HttpRequestException or IOException or JsonException or InvalidDataException or SocketException or UnauthorizedAccessException or TaskCanceledException)
            {
                return Results.Problem("The route-map container status is unavailable.", statusCode: 503);
            }
            finally { Gate.Release(); }
        });
        app.MapPost("/route-maps/start/{version}", async (string version, CancellationToken cancellationToken) =>
        {
            if (!InputCsvStore.IsVersion(version)) return Results.NotFound();
            await Gate.WaitAsync(cancellationToken);
            try
            {
                var container = await InspectAsync(docker, RouteMapContainerName, "render-route-maps", cancellationToken);
                if (container.Running) return Results.Conflict(new { detail = "Route maps are already being rendered." });
                await WriteTextAtomicallyAsync(RouteMapVersionFile, version, cancellationToken);
                await WriteAtomicallyAsync(RouteMapJobFile, new RouteMapJob(version, container.StartedAt), cancellationToken);
                using var response = await docker.PostAsync($"/containers/{container.Id}/start", null, cancellationToken);
                response.EnsureSuccessStatusCode();
                return Results.Accepted(value: new { state = "running" });
            }
            catch (Exception exception) when (exception is HttpRequestException or IOException or JsonException or InvalidDataException or SocketException or UnauthorizedAccessException or TaskCanceledException)
            {
                return Results.Problem("The route-map container could not be started.", statusCode: 503);
            }
            finally { Gate.Release(); }
        });
        await app.RunAsync();
    }

    private static HttpClient CreateDockerClient()
    {
        var handler = new SocketsHttpHandler
        {
            ConnectCallback = async (_, cancellationToken) =>
            {
                var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
                try
                {
                    await socket.ConnectAsync(new UnixDomainSocketEndPoint("/var/run/docker.sock"), cancellationToken);
                    return new NetworkStream(socket, ownsSocket: true);
                }
                catch
                {
                    socket.Dispose();
                    throw;
                }
            }
        };
        return new HttpClient(handler) { BaseAddress = new Uri("http://docker"), Timeout = TimeSpan.FromSeconds(10) };
    }

    private static string GetCheckState(ContainerState check) =>
        check.Running ? "running" : !check.Started ? "idle" : check.ExitCode is 0 or 2 ? "completed" : "failed";

    private static async Task<GeometryRequest?> ReadGeometryRequestAsync(CancellationToken cancellationToken)
    {
        if (!File.Exists(GeometryRequestFile)) return null;
        return JsonSerializer.Deserialize<GeometryRequest>(await File.ReadAllTextAsync(GeometryRequestFile, cancellationToken));
    }

    private static async Task<GeometryRefresh?> ReadGeometryRefreshAsync(CancellationToken cancellationToken)
    {
        if (!File.Exists(GeometryRefreshFile)) return null;
        return JsonSerializer.Deserialize<GeometryRefresh>(await File.ReadAllTextAsync(GeometryRefreshFile, cancellationToken));
    }

    private static async Task WriteAtomicallyAsync<T>(string path, T value, CancellationToken cancellationToken)
    {
        await WriteTextAtomicallyAsync(path, JsonSerializer.Serialize(value), cancellationToken);
    }

    private static async Task WriteTextAtomicallyAsync(string path, string value, CancellationToken cancellationToken)
    {
        var temporaryPath = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            await File.WriteAllTextAsync(temporaryPath, value, cancellationToken);
            File.Move(temporaryPath, path, true);
        }
        finally
        {
            if (File.Exists(temporaryPath)) File.Delete(temporaryPath);
        }
    }

    private static async Task<ContainerState> InspectAsync(HttpClient docker, string name, string service, CancellationToken cancellationToken)
    {
        using var ping = await docker.GetAsync("/_ping", cancellationToken);
        ping.EnsureSuccessStatusCode();
        using var response = await docker.GetAsync($"/containers/{name}/json", cancellationToken);
        response.EnsureSuccessStatusCode();
        using var document = await JsonDocument.ParseAsync(await response.Content.ReadAsStreamAsync(cancellationToken), cancellationToken: cancellationToken);
        var root = document.RootElement;
        var labels = root.GetProperty("Config").GetProperty("Labels");
        if (labels.GetProperty("com.docker.compose.project").GetString() != "jdc-route-planner" ||
            labels.GetProperty("com.docker.compose.service").GetString() != service)
        {
            throw new InvalidDataException("The configured container is not the expected Compose service.");
        }
        var state = root.GetProperty("State");
        return new ContainerState(root.GetProperty("Id").GetString()!, state.GetProperty("Running").GetBoolean(),
            state.GetProperty("Status").GetString() == "exited", state.GetProperty("ExitCode").GetInt32(),
            state.GetProperty("StartedAt").GetString() ?? "");
    }

    private sealed record ContainerState(string Id, bool Running, bool Started, int ExitCode, string StartedAt);
    private sealed record GeometryRequest(string Version, string PreviousCheckStartedAt, string? RunId = null);
    private sealed record GeometryRefresh(string Version, string PreviousGeometryStartedAt);
    private sealed record RouteMapJob(string Version, string PreviousStartedAt);
}