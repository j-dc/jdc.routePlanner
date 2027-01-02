using System.Text.Json;
using System.Globalization;
using System.Collections.Concurrent;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Mvc;
using RoutePlanner.Api;

if (args.Length == 1 && args[0] == "--matrix-worker")
{
    await MatrixWorker.RunAsync();
    return 0;
}

if (args.Length == 1 && args[0] == "--address-check-broker")
{
    await AddressCheckBroker.RunAsync();
    return 0;
}

if (args.Length == 1 && args[0] == "--health-check")
{
    using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
    try
    {
        using var response = await client.GetAsync("http://127.0.0.1:8080/api/health");
        return response.IsSuccessStatusCode ? 0 : 1;
    }
    catch (HttpRequestException)
    {
        return 1;
    }
    catch (TaskCanceledException)
    {
        return 1;
    }
}

var builder = WebApplication.CreateBuilder(args);
builder.WebHost.UseUrls("http://0.0.0.0:8080");
string[] trustedUiOrigins = ["https://routing.localtest.me", "http://routeplanner-ui:8080"];
builder.Services.AddCors(options => options.AddPolicy("routeplanner-ui", policy =>
    policy.WithOrigins(trustedUiOrigins)
        .AllowAnyHeader()
        .AllowAnyMethod()));

var reportPath = builder.Configuration["Review:SourceReportPath"] ?? "/source/address-check.json";
var outputDirectory = Path.GetDirectoryName(Path.GetFullPath(reportPath))!;
string GetVersionFilePath(string version, string fileName) => OutputPaths.FilePath(outputDirectory, version, fileName);
var inputCsvPath = builder.Configuration["Review:InputCsvPath"] ?? "/input/ritten.csv";
var reviewPath = builder.Configuration["Review:ReviewFilePath"] ?? "/review/address-review.json";
string GetReviewFilePath(string version) => version == "legacy" ? reviewPath
    : Path.Combine(Path.GetDirectoryName(Path.GetFullPath(reviewPath))!, $"address-review-{version}.json");
var photonApiBaseUrl = builder.Configuration["Review:PhotonApiBaseUrl"] ?? "http://photon:2322/api/";
var brokerUrl = builder.Configuration["AddressCheck:BrokerUrl"] ?? "http://address-check-broker:8081/";
var photonStatusUrl = builder.Configuration["AddressCheck:PhotonStatusUrl"] ?? "http://photon:2322/status";
var matrixWorkerUrl = builder.Configuration["Matrix:WorkerUrl"] ?? "http://matrix-worker:8082/";
var routeWorkerUrl = builder.Configuration["Route:WorkerUrl"] ?? "http://vroom-worker:8083/";
var pdfWorkerUrl = builder.Configuration["DriverPdf:WorkerUrl"] ?? "http://driver-pdf:8084/";
builder.Services.AddSingleton(new HttpClient { Timeout = TimeSpan.FromSeconds(15) });

var app = builder.Build();
app.UseRouting();
app.UseCors("routeplanner-ui");
var productSets = new ProductSetStore(reviewPath, outputDirectory);
var versionGates = new ConcurrentDictionary<string, SemaphoreSlim>(StringComparer.Ordinal);
app.Use(async (context, next) =>
{
    var version = context.Request.RouteValues["version"] as string;
    if (version is null || !InputCsvStore.VersionExists(inputCsvPath, version))
    {
        await next(context);
        return;
    }
    var gate = versionGates.GetOrAdd(version, _ => new SemaphoreSlim(1, 1));
    await gate.WaitAsync(context.RequestAborted);
    try { await next(context); }
    finally { gate.Release(); }
});
bool HasAllowedJsonOrigin(HttpRequest request) =>
    request.HasJsonContentType() &&
    (request.Headers.Origin.Count == 0 || trustedUiOrigins.Contains(request.Headers.Origin.ToString(), StringComparer.Ordinal));
var reviewStores = new ConcurrentDictionary<string, ReviewStore>(StringComparer.Ordinal);
ReviewStore? GetReviewStore(string version)
{
    if (!InputCsvStore.VersionExists(inputCsvPath, version)) return null;
    return reviewStores.GetOrAdd(version, key => new ReviewStore(
        GetVersionFilePath(key, "address-check.json"),
        InputCsvStore.InputPath(inputCsvPath, key),
        GetReviewFilePath(key),
        app.Services.GetRequiredService<HttpClient>(),
        photonApiBaseUrl));
}

var settingsStores = new ConcurrentDictionary<string, SettingsStore>(StringComparer.Ordinal);
SettingsStore? GetSettingsStore(string version)
{
    if (!InputCsvStore.VersionExists(inputCsvPath, version)) return null;
    return settingsStores.GetOrAdd(version, key => new SettingsStore(GetVersionFilePath(key, "settings.json")));
}

bool MatrixMatches(JsonElement metadata, MatrixRequest input)
{
    var locations = metadata.GetProperty("locations").Deserialize<List<MatrixLocation>>(new JsonSerializerOptions(JsonSerializerDefaults.Web));
    return metadata.GetProperty("version").GetString() == input.Version &&
        metadata.GetProperty("reviewFingerprint").GetString() == input.ReviewFingerprint &&
        metadata.GetProperty("reviewUpdatedAtUtc").GetDateTimeOffset() == input.ReviewUpdatedAtUtc &&
        metadata.GetProperty("locationFingerprint").GetString() == MatrixWorker.LocationFingerprint(input.Locations) &&
        locations is not null && locations.SequenceEqual(input.Locations);
}

int GetDriverCount(SettingsDocument settings, int deliveryCount)
{
    if (!settings.Settings.TryGetValue("nmbDrivers", out var value) ||
        !int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var count) || count < 1)
        throw new InvalidDataException("Vul bij de instellingen een geldig positief aantal chauffeurs in.");
    if (count > deliveryCount)
        throw new InvalidDataException("Er zijn meer chauffeurs dan leveringen.");
    return count;
}

int GetServiceSeconds(SettingsDocument settings)
{
    if (!settings.Settings.TryGetValue("serviceSeconds", out var value)) return 60;
    if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var seconds) || seconds < 1)
        throw new InvalidDataException("Vul bij de instellingen een geldig positief geheel aantal seconden levertijd in.");
    return seconds;
}

int GetNonNegativeSetting(SettingsDocument settings, string key, int defaultValue, bool allowZero)
{
    if (!settings.Settings.TryGetValue(key, out var value)) return defaultValue;
    if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var result) ||
        result < (allowZero ? 0 : 1))
        throw new InvalidDataException($"De instelling {key} moet een geldig {(allowZero ? "niet-negatief" : "positief")} geheel getal zijn.");
    return result;
}

async Task<RouteCalculationInput> GetRouteInputAsync(string version, CancellationToken cancellationToken)
{
    var review = GetReviewStore(version) ?? throw new FileNotFoundException();
    var settingsStore = GetSettingsStore(version) ?? throw new FileNotFoundException();
    var settings = await settingsStore.GetAsync(cancellationToken);
    if (settings.StartLocation is null) throw new InvalidDataException("Stel eerst een startlocatie in.");
    var input = MatrixWorker.CreateRequest(version, await review.GetAsync(cancellationToken), settings);
    var count = GetDriverCount(settings, input.Locations.Count - 1);
    var serviceSeconds = GetServiceSeconds(settings);
    var capacity = GetNonNegativeSetting(settings, "Capacity", 60, false);
    var reloadSeconds = GetNonNegativeSetting(settings, "reloadSeconds", 600, true);
    var maxDifferenceMinutes = GetNonNegativeSetting(settings, "maxDifferenceMinutes", 30, true);
    var (inputHash, counts) = await InputCsvStore.ReadDeliveryCountsAsync(
        InputCsvStore.InputPath(inputCsvPath, version), cancellationToken);
    if (counts.Count != input.Locations.Count - 1 ||
        input.Locations.Skip(1).Any(location => !counts.ContainsKey(location.CsvRecordNumber!.Value)))
        throw new InvalidDataException("De leveringen komen niet overeen met de bevestigde adressen.");
    var deliveryCounts = input.Locations.Skip(1).Select(location => counts[location.CsvRecordNumber!.Value]).ToArray();
    var client = app.Services.GetRequiredService<HttpClient>();
    using var response = await client.GetAsync(new Uri(new Uri(matrixWorkerUrl), $"status/{Uri.EscapeDataString(version)}"), cancellationToken);
    response.EnsureSuccessStatusCode();
    var matrixStatus = await response.Content.ReadFromJsonAsync<MatrixStatus>(cancellationToken);
    if (matrixStatus?.State != "completed")
        throw new InvalidDataException("Een actuele, volledig berekende matrix is vereist.");
    var path = MatrixWorker.MatrixPath(outputDirectory, version);
    var bytes = await File.ReadAllBytesAsync(path, cancellationToken);
    using var matrix = JsonDocument.Parse(bytes);
    if (!MatrixMatches(matrix.RootElement.GetProperty("metadata"), input))
        throw new InvalidDataException("De matrix is verouderd; bereken deze opnieuw.");
    return new RouteCalculationInput(version, Convert.ToHexString(SHA256.HashData(bytes)), inputHash,
        count, serviceSeconds, capacity, reloadSeconds, maxDifferenceMinutes, deliveryCounts);
}

async Task<MatrixStatus> GetRouteStatusAsync(string version, HttpClient client, CancellationToken cancellationToken)
{
    using var response = await client.GetAsync(new Uri(new Uri(routeWorkerUrl), $"status/{Uri.EscapeDataString(version)}"), cancellationToken);
    response.EnsureSuccessStatusCode();
    var status = await response.Content.ReadFromJsonAsync<MatrixStatus>(cancellationToken)
        ?? throw new JsonException("De routestatus is leeg.");
    if (status.State != "completed") return status;
    try
    {
        var input = await GetRouteInputAsync(version, cancellationToken);
        var path = GetVersionFilePath(version, "routes.json");
        await using var stream = File.OpenRead(path);
        using var routes = await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken);
        var metadata = routes.RootElement.GetProperty("metadata");
        if (!metadata.TryGetProperty("serviceTimeModel", out var serviceModel) ||
            serviceModel.GetString() != "per-location-visit-v1" ||
            !metadata.TryGetProperty("serviceSecondsPerVisit", out var serviceSeconds) ||
            serviceSeconds.GetInt32() != input.ServiceSeconds)
            return new MatrixStatus("stale", "De levertijd is gewijzigd; bereken de routes opnieuw.");
        if (!metadata.TryGetProperty("optimization", out var optimization) ||
            optimization.GetString() != "vroom-capacity-multitrip-v2" ||
            !metadata.TryGetProperty("deliveryUnitModel", out var deliveryUnitModel) ||
            deliveryUnitModel.GetString() != "one-delivery-per-unit-v1")
            return new MatrixStatus("stale", "De routeoptimalisatie is gewijzigd; bereken de routes opnieuw.");
        if (metadata.GetProperty("version").GetString() != version ||
            metadata.GetProperty("matrixSha256").GetString() != input.MatrixSha256 ||
            metadata.GetProperty("inputSha256").GetString() != input.InputSha256 ||
            metadata.GetProperty("driverCount").GetInt32() != input.DriverCount ||
            metadata.GetProperty("capacity").GetInt32() != input.Capacity ||
            metadata.GetProperty("reloadSeconds").GetInt32() != input.ReloadSeconds ||
            metadata.GetProperty("maxAllowedDifferenceSeconds").GetInt64() != (long)input.MaxDifferenceMinutes * 60)
            return new MatrixStatus("stale", "De invoer, matrix of instellingen zijn gewijzigd; bereken de routes opnieuw.");
        return status;
    }
    catch (Exception exception) when (exception is FileNotFoundException or InvalidDataException or ArgumentException or JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
    {
        return new MatrixStatus("stale", "De routes zijn niet meer geldig; controleer de matrix en instellingen.");
    }
}

async Task<bool> VersionHasRunningTaskAsync(string version, HttpClient client, CancellationToken cancellationToken)
{
    var escaped = Uri.EscapeDataString(version);
    var statuses = new[]
    {
        new Uri(new Uri(brokerUrl), $"status/{escaped}"),
        new Uri(new Uri(brokerUrl), $"geometry/status/{escaped}"),
        new Uri(new Uri(brokerUrl), $"route-maps/status/{escaped}"),
        new Uri(new Uri(matrixWorkerUrl), $"status/{escaped}"),
        new Uri(new Uri(routeWorkerUrl), $"status/{escaped}"),
        new Uri(new Uri(pdfWorkerUrl), $"status/{escaped}")
    };
    foreach (var uri in statuses)
    {
        using var response = await client.GetAsync(uri, cancellationToken);
        response.EnsureSuccessStatusCode();
        var status = await response.Content.ReadFromJsonAsync<AddressCheckStatus>(cancellationToken)
            ?? throw new JsonException("Een taakstatus is ongeldig.");
        if (status.State == "running") return true;
        if (status.State is not ("idle" or "busy" or "completed" or "failed" or "stale"))
            throw new JsonException("Een taakstatus is ongeldig.");
    }
    return false;
}

async Task<JsonElement> ReadOsmGeometryAsync(string version, CancellationToken cancellationToken)
{
    var selectedReport = GetVersionFilePath(version, "address-check.json");
    var geometryPath = GetVersionFilePath(version, "osm-geometry.geojson");
    var reportBytes = await File.ReadAllBytesAsync(selectedReport, cancellationToken);
    var reviewBytes = await File.ReadAllBytesAsync(GetReviewFilePath(version), cancellationToken);
    using var geometry = JsonDocument.Parse(await File.ReadAllBytesAsync(geometryPath, cancellationToken));
    var root = geometry.RootElement;
    if (root.ValueKind != JsonValueKind.Object ||
        !root.TryGetProperty("type", out var type) || type.ValueKind != JsonValueKind.String || type.GetString() != "FeatureCollection" ||
        !root.TryGetProperty("features", out var features) || features.ValueKind != JsonValueKind.Array ||
        !root.TryGetProperty("metadata", out var metadata) || metadata.ValueKind != JsonValueKind.Object ||
        !metadata.TryGetProperty("sourceReportSha256", out var sourceHash) || sourceHash.ValueKind != JsonValueKind.String ||
        !string.Equals(sourceHash.GetString(), Convert.ToHexString(SHA256.HashData(reportBytes)), StringComparison.OrdinalIgnoreCase) ||
        !metadata.TryGetProperty("sourceReviewSha256", out var reviewHash) || reviewHash.ValueKind != JsonValueKind.String ||
        !string.Equals(reviewHash.GetString(), Convert.ToHexString(SHA256.HashData(reviewBytes)), StringComparison.OrdinalIgnoreCase))
        throw new InvalidDataException("De OSM-geometrie past niet bij de huidige adrescontrole.");
    return root.Clone();
}

IResult SettingsFailure(Exception exception) => exception switch
{
    ArgumentException => Results.Problem(exception.Message, statusCode: StatusCodes.Status400BadRequest),
    JsonException => Results.Problem("Het instellingenbestand bevat ongeldige JSON.", statusCode: StatusCodes.Status409Conflict),
    _ => Results.Problem("Het instellingenbestand kon niet worden gelezen of opgeslagen.", statusCode: StatusCodes.Status500InternalServerError)
};

app.MapGet("/api/health", () => Results.Ok(new { status = "ok" }));

app.MapGet("/api/versions/{version}/settings", async (string version, CancellationToken cancellationToken) =>
{
    var store = GetSettingsStore(version);
    if (store is null) return Results.NotFound();
    try { return Results.Ok(await store.GetAsync(cancellationToken)); }
    catch (Exception exception) when (exception is JsonException or IOException or UnauthorizedAccessException) { return SettingsFailure(exception); }
});

app.MapPost("/api/versions/{version}/start-location/search", async (string version, PhotonSearchRequest request, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetSettingsStore(version) is null) return Results.NotFound();
    try { return Results.Ok(await SettingsStore.SearchAsync(client, new Uri(photonApiBaseUrl, UriKind.Absolute), request.Query, cancellationToken)); }
    catch (ArgumentException exception) { return Results.Problem(exception.Message, statusCode: StatusCodes.Status400BadRequest); }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException)
    {
        return Results.Problem("De lokale Photon-geocoder is niet beschikbaar.", statusCode: StatusCodes.Status502BadGateway);
    }
});

app.MapGet("/api/versions/{version}/start-location", async (string version, CancellationToken cancellationToken) =>
{
    var store = GetSettingsStore(version);
    if (store is null) return Results.NotFound();
    try
    {
        var location = (await store.GetAsync(cancellationToken)).StartLocation;
        return location is null ? Results.NotFound() : Results.Ok(location);
    }
    catch (Exception exception) when (exception is JsonException or IOException or UnauthorizedAccessException) { return SettingsFailure(exception); }
});

app.MapPut("/api/versions/{version}/start-location", async (string version, StartLocation location, CancellationToken cancellationToken) =>
{
    var store = GetSettingsStore(version);
    if (store is null) return Results.NotFound();
    try
    {
        await store.SetStartLocationAsync(location, cancellationToken);
        return Results.Ok(location);
    }
    catch (Exception exception) when (exception is ArgumentException or JsonException or IOException or UnauthorizedAccessException) { return SettingsFailure(exception); }
});

app.MapDelete("/api/versions/{version}/start-location", async (string version, CancellationToken cancellationToken) =>
{
    var store = GetSettingsStore(version);
    if (store is null) return Results.NotFound();
    try { return await store.RemoveStartLocationAsync(cancellationToken) ? Results.NoContent() : Results.NotFound(); }
    catch (Exception exception) when (exception is JsonException or IOException or UnauthorizedAccessException) { return SettingsFailure(exception); }
});

app.MapGet("/api/versions/{version}/settings/{key}", async (string version, string key, CancellationToken cancellationToken) =>
{
    var store = GetSettingsStore(version);
    if (store is null || !SettingsStore.IsKey(key)) return Results.NotFound();
    try
    {
        var settings = (await store.GetAsync(cancellationToken)).Settings;
        return settings.TryGetValue(key, out var value) ? Results.Ok(new { key, value }) : Results.NotFound();
    }
    catch (Exception exception) when (exception is JsonException or IOException or UnauthorizedAccessException) { return SettingsFailure(exception); }
});

app.MapPut("/api/versions/{version}/settings/{key}", async (string version, string key, SettingValueRequest request, CancellationToken cancellationToken) =>
{
    var store = GetSettingsStore(version);
    if (store is null) return Results.NotFound();
    if (request.Value is null) return Results.Problem("De waarde ontbreekt.", statusCode: StatusCodes.Status400BadRequest);
    try
    {
        await store.SetAsync(key, request.Value, cancellationToken);
        return Results.Ok(new { key, value = request.Value });
    }
    catch (Exception exception) when (exception is ArgumentException or JsonException or IOException or UnauthorizedAccessException) { return SettingsFailure(exception); }
});

app.MapDelete("/api/versions/{version}/settings/{key}", async (string version, string key, CancellationToken cancellationToken) =>
{
    var store = GetSettingsStore(version);
    if (store is null || !SettingsStore.IsKey(key)) return Results.NotFound();
    try { return await store.RemoveAsync(key, cancellationToken) ? Results.NoContent() : Results.NotFound(); }
    catch (Exception exception) when (exception is JsonException or IOException or UnauthorizedAccessException) { return SettingsFailure(exception); }
});

app.MapGet("/api/versions", () => Results.Ok(InputCsvStore.ListVersions(inputCsvPath)));
app.MapGet("/api/product-sets", async (CancellationToken cancellationToken) =>
{
    try { return Results.Ok(await productSets.ListAsync(cancellationToken)); }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException or InvalidDataException)
    {
        app.Logger.LogWarning("Productensets konden niet worden gelezen ({ErrorType}).", exception.GetType().Name);
        return Results.Problem("De productensets konden niet worden gelezen.", statusCode: 503);
    }
});
app.MapGet("/api/product-sets/{id}", async (string id, CancellationToken cancellationToken) =>
{
    try
    {
        var set = (await productSets.ListAsync(cancellationToken)).SingleOrDefault(item => item.Id == id);
        return set is null ? Results.NotFound() : Results.Ok(set);
    }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException or InvalidDataException)
    {
        app.Logger.LogWarning("Productenset kon niet worden gelezen ({ErrorType}).", exception.GetType().Name);
        return Results.Problem("De productenset kon niet worden gelezen.", statusCode: 503);
    }
});
app.MapPost("/api/product-sets", async (SaveProductSetRequest request, HttpRequest httpRequest, CancellationToken cancellationToken) =>
{
    if (!HasAllowedJsonOrigin(httpRequest)) return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try
    {
        var saved = await productSets.SaveAsync(null, request, cancellationToken);
        return Results.Created($"/api/product-sets/{saved.Id}", saved);
    }
    catch (InvalidDataException exception) { return Results.Problem(exception.Message, statusCode: 400); }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException)
    {
        app.Logger.LogWarning("Productenset kon niet worden opgeslagen ({ErrorType}).", exception.GetType().Name);
        return Results.Problem("De productenset kon niet worden opgeslagen.", statusCode: 500);
    }
});
app.MapPut("/api/product-sets/{id}", async (string id, SaveProductSetRequest request, HttpRequest httpRequest, CancellationToken cancellationToken) =>
{
    if (!HasAllowedJsonOrigin(httpRequest)) return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try { return Results.Ok(await productSets.SaveAsync(id, request, cancellationToken)); }
    catch (FileNotFoundException) { return Results.NotFound(); }
    catch (InvalidDataException exception) { return Results.Problem(exception.Message, statusCode: 400); }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException)
    {
        app.Logger.LogWarning("Productenset kon niet worden opgeslagen ({ErrorType}).", exception.GetType().Name);
        return Results.Problem("De productenset kon niet worden opgeslagen.", statusCode: 500);
    }
});
app.MapDelete("/api/product-sets/{id}", async (string id, HttpRequest httpRequest, CancellationToken cancellationToken) =>
{
    if (!HasAllowedJsonOrigin(httpRequest)) return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try { await productSets.DeleteAsync(id, cancellationToken); return Results.NoContent(); }
    catch (FileNotFoundException) { return Results.NotFound(); }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException)
    {
        app.Logger.LogWarning("Productenset kon niet worden verwijderd ({ErrorType}).", exception.GetType().Name);
        return Results.Problem("De productenset kon niet worden verwijderd.", statusCode: 500);
    }
});
app.MapGet("/api/versions/{version}/product-set", async (string version, CancellationToken cancellationToken) =>
{
    if (!InputCsvStore.VersionExists(inputCsvPath, version)) return Results.NotFound();
    try
    {
        var snapshot = await productSets.ReadSnapshotAsync(version, cancellationToken);
        return snapshot is null ? Results.NoContent() : Results.Ok(snapshot);
    }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException or InvalidDataException)
    {
        app.Logger.LogWarning("Productenset van planning kon niet worden gelezen ({ErrorType}).", exception.GetType().Name);
        return Results.Problem("De productenset van de planning kon niet worden gelezen.", statusCode: 503);
    }
});
app.MapPut("/api/versions/{version}/product-set", async (string version, SelectProductSetRequest request, HttpRequest httpRequest, HttpClient client, CancellationToken cancellationToken) =>
{
    if (!InputCsvStore.VersionExists(inputCsvPath, version)) return Results.NotFound();
    if (!HasAllowedJsonOrigin(httpRequest)) return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try
    {
        if (await VersionHasRunningTaskAsync(version, client, cancellationToken))
            return Results.Problem("Deze planning wordt nog verwerkt.", statusCode: 409);
        var deliveries = await InputCsvStore.ReadEditableDeliveriesAsync(InputCsvStore.InputPath(inputCsvPath, version), cancellationToken);
        if (!string.Equals(deliveries.InputHash, request.InputHash, StringComparison.OrdinalIgnoreCase))
            return Results.Problem("De leveringen zijn intussen gewijzigd. Laad de planning opnieuw.", statusCode: 409);
        var existing = deliveries.Deliveries.SelectMany(record => InputCsvStore.GetProducts(record.Delivery))
            .Select(product => product.Product);
        return Results.Ok(await productSets.SelectAsync(version, request.ProductSetId, existing, cancellationToken));
    }
    catch (VersionAlreadyExistsException) { return Results.Problem("Deze planning heeft al een productenset.", statusCode: 409); }
    catch (InvalidDataException exception) { return Results.Problem(exception.Message, statusCode: 400); }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException or HttpRequestException or TaskCanceledException)
    {
        app.Logger.LogWarning("Productenset kon niet worden gekozen ({ErrorType}).", exception.GetType().Name);
        return Results.Problem("De productenset kon niet worden gekozen.", statusCode: 503);
    }
});
app.MapPost("/api/versions/create-empty", async (
    CreatePlanningRequest request, HttpRequest httpRequest, CancellationToken cancellationToken) =>
{
    if (!HasAllowedJsonOrigin(httpRequest))
        return Results.Problem("Invalid request origin or content type.", statusCode: StatusCodes.Status403Forbidden);
    try
    {
        if (!(await productSets.ListAsync(cancellationToken)).Any(set => set.Id == request.ProductSetId))
            return Results.Problem("Kies een bestaande productenset.", statusCode: 400);
        var name = request.Name ?? string.Empty;
        var gate = versionGates.GetOrAdd(name, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancellationToken);
        try
        {
            var version = await InputCsvStore.CreateEmptyAsync(
                inputCsvPath, outputDirectory, reviewPath, name, cancellationToken);
            try { await productSets.SelectAsync(version, request.ProductSetId, [], cancellationToken); }
            catch
            {
                File.Delete(InputCsvStore.InputPath(inputCsvPath, version));
                var directory = OutputPaths.VersionDirectory(outputDirectory, version);
                if (Directory.Exists(directory) && !Directory.EnumerateFileSystemEntries(directory).Any()) Directory.Delete(directory);
                throw;
            }
            return Results.Created($"/api/versions/{Uri.EscapeDataString(version)}", new CreatePlanningResponse(version));
        }
        finally { gate.Release(); }
    }
    catch (VersionAlreadyExistsException)
    {
        return Results.Problem("Deze versienaam of bijbehorende uitvoer bestaat al. Kies een andere naam.", statusCode: StatusCodes.Status409Conflict);
    }
    catch (InvalidDataException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status400BadRequest);
    }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
    {
        return Results.Problem("De planning kon niet worden opgeslagen.", statusCode: StatusCodes.Status500InternalServerError);
    }
})
.WithName("CreateEmptyPlanning")
.WithSummary("Maak een routeplanning zonder leveringen")
.Produces<CreatePlanningResponse>(StatusCodes.Status201Created)
.ProducesProblem(StatusCodes.Status400BadRequest)
.ProducesProblem(StatusCodes.Status403Forbidden)
.ProducesProblem(StatusCodes.Status409Conflict)
.ProducesProblem(StatusCodes.Status500InternalServerError);

app.MapGet("/api/versions/{version}", (string version) =>
    InputCsvStore.VersionExists(inputCsvPath, version)
        ? Results.Ok(new { id = version })
        : Results.NotFound());

app.MapGet("/api/versions/{version}/deliveries", async (string version, CancellationToken cancellationToken) =>
{
    if (!InputCsvStore.VersionExists(inputCsvPath, version)) return Results.NotFound();
    try
    {
        return Results.Ok(await InputCsvStore.ReadEditableDeliveriesAsync(
            InputCsvStore.InputPath(inputCsvPath, version), cancellationToken));
    }
    catch (FileNotFoundException)
    {
        return Results.NotFound();
    }
    catch (InvalidDataException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status409Conflict);
    }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
    {
        return Results.Problem("De leveringen konden niet worden gelezen.", statusCode: StatusCodes.Status503ServiceUnavailable);
    }
})
.WithName("GetDeliveries")
.WithSummary("Haal de bewerkbare leveringen van een planning op")
.Produces<DeliveryListResponse>()
.ProducesProblem(StatusCodes.Status409Conflict)
.ProducesProblem(StatusCodes.Status503ServiceUnavailable)
.Produces(StatusCodes.Status404NotFound);

app.MapPut("/api/versions/{version}/deliveries", async (
    string version,
    ReplaceDeliveriesRequest request,
    HttpRequest httpRequest,
    HttpClient client,
    CancellationToken cancellationToken) =>
{
    if (!InputCsvStore.VersionExists(inputCsvPath, version)) return Results.NotFound();
    if (!HasAllowedJsonOrigin(httpRequest))
        return Results.Problem("Invalid request origin or content type.", statusCode: StatusCodes.Status403Forbidden);
    try
    {
        if (await VersionHasRunningTaskAsync(version, client, cancellationToken))
            return Results.Problem("Deze planning wordt nog verwerkt en kan nu niet worden aangepast.", statusCode: StatusCodes.Status409Conflict);
        var productSet = await productSets.ReadSnapshotAsync(version, cancellationToken);
        if (productSet is not null && request.Deliveries is not null)
        {
            var allowed = new HashSet<string>(productSet.Products, StringComparer.OrdinalIgnoreCase);
            if (request.Deliveries.Where(delivery => delivery is not null)
                .SelectMany(InputCsvStore.GetProducts)
                .Any(product => product is not null && !string.IsNullOrWhiteSpace(product.Product) && !allowed.Contains(product.Product.Trim())))
                return Results.Problem("Een product komt niet voor in de productenset van deze planning.", statusCode: 400);
        }
        var reusePath = GetVersionFilePath(version, "address-check-reuse.json");
        var reuse = await AddressCheckReuse.PrepareAsync(
            InputCsvStore.InputPath(inputCsvPath, version), GetVersionFilePath(version, "address-check.json"),
            reusePath, request, cancellationToken);
        if (reuse is not null && string.Equals(reuse.SourceInputSha256, request.InputHash, StringComparison.OrdinalIgnoreCase))
            await GetReviewStore(version)!.GetAsync(cancellationToken);
        var updated = await InputCsvStore.ReplaceDeliveriesAsync(
            inputCsvPath, version, request, cancellationToken,
            reuse is null ? null : (hash, token) => AddressCheckReuse.WriteAsync(reusePath, reuse with { InputSha256 = hash }, token));
        return Results.Ok(updated);
    }
    catch (StaleInputException)
    {
        return Results.Problem("De leveringen zijn intussen gewijzigd. Laad de planning opnieuw voordat je wijzigingen opslaat.", statusCode: StatusCodes.Status409Conflict);
    }
    catch (InvalidDataException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status400BadRequest);
    }
    catch (FileNotFoundException)
    {
        return Results.NotFound();
    }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException)
    {
        return Results.Problem("De taakstatus kon niet worden gecontroleerd; de leveringen zijn niet aangepast.", statusCode: StatusCodes.Status503ServiceUnavailable);
    }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
    {
        return Results.Problem("De leveringen konden niet worden opgeslagen.", statusCode: StatusCodes.Status500InternalServerError);
    }
})
.WithMetadata(new RequestSizeLimitAttribute(10 * 1024 * 1024))
.WithName("ReplaceDeliveries")
.WithSummary("Vervang de leveringen en maak resultaten opnieuw noodzakelijk")
.Produces<DeliveryListResponse>()
.ProducesProblem(StatusCodes.Status400BadRequest)
.ProducesProblem(StatusCodes.Status403Forbidden)
.ProducesProblem(StatusCodes.Status409Conflict)
.ProducesProblem(StatusCodes.Status500InternalServerError)
.ProducesProblem(StatusCodes.Status503ServiceUnavailable)
.Produces(StatusCodes.Status404NotFound);

app.MapGet("/api/versions/{version}/summary", async (string version, CancellationToken cancellationToken) =>
{
    var store = GetReviewStore(version);
    if (store is null) return Results.NotFound();
    try
    {
        if (!File.Exists(GetVersionFilePath(version, "address-check.json")))
        {
            var deliveries = await InputCsvStore.ReadEditableDeliveriesAsync(
                InputCsvStore.InputPath(inputCsvPath, version), cancellationToken);
            return Results.Ok(new PlanningSummaryResponse(version, deliveries.Deliveries.Count, false, null, null, null));
        }
        var review = await store.GetAsync(cancellationToken);
        return Results.Ok(new PlanningSummaryResponse(version, review.TotalRecords, true,
            review.AcceptedCount, review.PendingCount, review.UnresolvedCount));
    }
    catch (Exception exception) when (exception is FileNotFoundException or InvalidDataException or JsonException)
    {
        return Results.Problem("Het overzicht van deze planning is niet beschikbaar. Controleer de invoer en adrescontrole.", statusCode: 409);
    }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
    {
        return Results.Problem("Het overzicht van deze planning kan niet worden gelezen.", statusCode: 503);
    }
})
.WithName("GetPlanningSummary")
.WithSummary("Bekijk een kort overzicht van een routeplanning")
.Produces<PlanningSummaryResponse>()
.ProducesProblem(StatusCodes.Status409Conflict)
.ProducesProblem(StatusCodes.Status503ServiceUnavailable)
.Produces(StatusCodes.Status404NotFound);

app.MapDelete("/api/versions/{version}", async (string version, HttpRequest request, HttpClient client, CancellationToken cancellationToken) =>
{
    if (!InputCsvStore.VersionExists(inputCsvPath, version)) return Results.NotFound();
    if (!HasAllowedJsonOrigin(request))
        return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try
    {
        if (await VersionHasRunningTaskAsync(version, client, cancellationToken))
            return Results.Problem("Deze planning wordt nog verwerkt en kan nu niet worden verwijderd.", statusCode: 409);

        var versionDirectory = OutputPaths.VersionDirectory(outputDirectory, version);
        if (Directory.Exists(versionDirectory))
        {
            if ((File.GetAttributes(versionDirectory) & FileAttributes.ReparsePoint) != 0)
                return Results.Problem("De uitvoermap is een koppeling en kan niet veilig worden verwijderd.", statusCode: 409);
            Directory.Delete(versionDirectory, recursive: true);
        }
        var currentReview = GetReviewFilePath(version);
        var archiveDirectory = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(reviewPath))!, "archive");
        if (Directory.Exists(archiveDirectory))
        {
            var prefix = Path.GetFileNameWithoutExtension(currentReview);
            var archivePattern = $@"\A{System.Text.RegularExpressions.Regex.Escape(prefix)}-[0-9]{{8}}T[0-9]{{9}}Z-[0-9a-f]{{32}}\.json\z";
            foreach (var path in Directory.EnumerateFiles(archiveDirectory))
                if (System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(path), archivePattern))
                    File.Delete(path);
        }
        File.Delete(currentReview);
        var selectionsPath = ManualInput.SelectionsPath(currentReview);
        if (File.Exists(selectionsPath)) File.Delete(selectionsPath);
        File.Delete(InputCsvStore.InputPath(inputCsvPath, version));
        reviewStores.TryRemove(version, out _);
        settingsStores.TryRemove(version, out _);
        return Results.NoContent();
    }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException)
    {
        return Results.Problem("De taakstatus is niet beschikbaar; de planning is niet verwijderd.", statusCode: 503);
    }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
    {
        app.Logger.LogWarning("Planning kon niet volledig worden verwijderd ({ErrorType}).", exception.GetType().Name);
        return Results.Problem("Verwijderen is niet voltooid; sommige bestanden zijn mogelijk al verwijderd. Probeer opnieuw.", statusCode: 500);
    }
})
.WithName("DeletePlanning")
.WithSummary("Verwijder een routeplanning en de bijbehorende gegevens")
.Produces(StatusCodes.Status204NoContent)
.ProducesProblem(StatusCodes.Status403Forbidden)
.ProducesProblem(StatusCodes.Status409Conflict)
.ProducesProblem(StatusCodes.Status500InternalServerError)
.ProducesProblem(StatusCodes.Status503ServiceUnavailable)
.Produces(StatusCodes.Status404NotFound);

app.MapGet("/api/versions/{version}/matrix-calculation", async (string version, HttpClient client, CancellationToken cancellationToken) =>
{
    if (!InputCsvStore.VersionExists(inputCsvPath, version))
        return Results.NotFound();
    try
    {
        using var response = await client.GetAsync(new Uri(new Uri(matrixWorkerUrl), $"status/{Uri.EscapeDataString(version)}"), cancellationToken);
        if (!response.IsSuccessStatusCode) return Results.Problem("De matrixstatus is niet beschikbaar.", statusCode: 503);
        var status = await response.Content.ReadFromJsonAsync<MatrixStatus>(cancellationToken);
        if (status?.State == "completed")
        {
            try
            {
                var input = MatrixWorker.CreateRequest(version, await GetReviewStore(version)!.GetAsync(cancellationToken),
                    await GetSettingsStore(version)!.GetAsync(cancellationToken));
                var matrixPath = MatrixWorker.MatrixPath(outputDirectory, version);
                await using var stream = File.OpenRead(matrixPath);
                using var matrix = await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken);
                var metadata = matrix.RootElement.GetProperty("metadata");
                if (!MatrixMatches(metadata, input))
                    status = new MatrixStatus("stale", "De review of startlocatie is gewijzigd; bereken de matrix opnieuw.");
            }
            catch (Exception exception) when (exception is FileNotFoundException or InvalidDataException or ArgumentException or JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
            {
                status = new MatrixStatus("stale", "De matrix is niet meer geldig; controleer de review en bereken opnieuw.");
            }
        }
        return status is null ? Results.Problem("De matrixstatus is ongeldig.", statusCode: 502) : Results.Ok(status);
    }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException or IOException or UnauthorizedAccessException)
    {
        return Results.Problem("De matrixstatus is niet beschikbaar.", statusCode: 503);
    }
})
.WithName("GetMatrixStatus")
.WithSummary("Bekijk de status van de matrixberekening")
.Produces<MatrixStatus>()
.ProducesProblem(StatusCodes.Status503ServiceUnavailable)
.Produces(StatusCodes.Status404NotFound);

app.MapPost("/api/versions/{version}/matrix-calculation", async (string version, HttpRequest request, HttpClient client, CancellationToken cancellationToken) =>
{
    var review = GetReviewStore(version);
    var settings = GetSettingsStore(version);
    if (review is null || settings is null) return Results.NotFound();
    if (!HasAllowedJsonOrigin(request))
        return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try
    {
        var input = MatrixWorker.CreateRequest(version, await review.GetAsync(cancellationToken), await settings.GetAsync(cancellationToken));
        using var response = await client.PostAsJsonAsync(new Uri(new Uri(matrixWorkerUrl), "start"), input, cancellationToken);
        if (response.StatusCode == System.Net.HttpStatusCode.Conflict)
            return Results.Conflict(new { detail = "Er loopt al een matrixberekening." });
        if (!response.IsSuccessStatusCode)
            return Results.Problem("De matrixberekening of Valhalla is niet beschikbaar.", statusCode: 503);
        return Results.Accepted($"/api/versions/{Uri.EscapeDataString(version)}/matrix-calculation", new MatrixStatus("running"));
    }
    catch (FileNotFoundException)
    {
        return Results.Problem("De adrescontrole of review ontbreekt.", statusCode: 404);
    }
    catch (InvalidDataException exception)
    {
        return Results.Problem(exception.Message, statusCode: 409);
    }
    catch (ArgumentException)
    {
        return Results.Problem("De startlocatie is ongeldig.", statusCode: 409);
    }
    catch (JsonException)
    {
        return Results.Problem("De review of instellingen bevatten ongeldige JSON.", statusCode: 409);
    }
    catch (Exception exception) when (exception is HttpRequestException or IOException or UnauthorizedAccessException or TaskCanceledException)
    {
        return Results.Problem("De matrixberekening of Valhalla is niet beschikbaar.", statusCode: 503);
    }
})
.WithName("CalculateMatrix")
.WithSummary("Start matrixberekening voor een routeplanning")
.WithDescription("Start een asynchrone Valhalla-matrixberekening voor de bevestigde leveringen.")
.Produces<MatrixStatus>(StatusCodes.Status202Accepted)
.ProducesProblem(StatusCodes.Status409Conflict)
.ProducesProblem(StatusCodes.Status503ServiceUnavailable)
.Produces(StatusCodes.Status404NotFound);

app.MapGet("/api/versions/{version}/route-calculation", async (string version, HttpClient client, CancellationToken cancellationToken) =>
{
    if (!InputCsvStore.VersionExists(inputCsvPath, version))
        return Results.NotFound();
    try { return Results.Ok(await GetRouteStatusAsync(version, client, cancellationToken)); }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException or IOException or UnauthorizedAccessException)
    {
        return Results.Problem("De routestatus is niet beschikbaar.", statusCode: 503);
    }
})
.WithName("GetRouteStatus")
.WithSummary("Bekijk de status van de routeberekening")
.Produces<MatrixStatus>()
.ProducesProblem(StatusCodes.Status503ServiceUnavailable)
.Produces(StatusCodes.Status404NotFound);

app.MapPost("/api/versions/{version}/route-calculation", async (string version, HttpRequest request, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetReviewStore(version) is null || GetSettingsStore(version) is null) return Results.NotFound();
    if (!HasAllowedJsonOrigin(request))
        return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try
    {
        var input = await GetRouteInputAsync(version, cancellationToken);
        using var response = await client.PostAsJsonAsync(new Uri(new Uri(routeWorkerUrl), "start"),
            input, cancellationToken);
        if (response.StatusCode == System.Net.HttpStatusCode.Conflict)
            return Results.Conflict(new { detail = "Er loopt al een routeberekening." });
        if (!response.IsSuccessStatusCode)
            return Results.Problem("De routeworker is niet beschikbaar.", statusCode: 503);
        return Results.Accepted($"/api/versions/{Uri.EscapeDataString(version)}/route-calculation", new MatrixStatus("running"));
    }
    catch (FileNotFoundException) { return Results.Problem("De matrix of review ontbreekt.", statusCode: 409); }
    catch (InvalidDataException exception) { return Results.Problem(exception.Message, statusCode: 409); }
    catch (Exception exception) when (exception is ArgumentException or JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
    {
        return Results.Problem("De matrix of instellingen zijn ongeldig; controleer de invoer.", statusCode: 409);
    }
    catch (Exception exception) when (exception is HttpRequestException or IOException or UnauthorizedAccessException or TaskCanceledException)
    {
        return Results.Problem("De routeberekening of matrixstatus is niet beschikbaar.", statusCode: 503);
    }
})
.WithName("CalculateRoute")
.WithSummary("Start routeberekening voor een routeplanning")
.WithDescription("Verdeel leveringen met VROOM over de geselecteerde chauffeurs.")
.Produces<MatrixStatus>(StatusCodes.Status202Accepted)
.ProducesProblem(StatusCodes.Status409Conflict)
.ProducesProblem(StatusCodes.Status503ServiceUnavailable)
.Produces(StatusCodes.Status404NotFound);

app.MapGet("/api/versions/{version}/driver-pdf-data", async (string version, HttpClient client, CancellationToken cancellationToken) =>
{
    var store = GetReviewStore(version);
    if (store is null) return Results.NotFound();
    try
    {
        if ((await GetRouteStatusAsync(version, client, cancellationToken)).State != "completed")
            return Results.Problem("Er is geen actuele voltooide routeberekening.", statusCode: 409);
        var input = await GetRouteInputAsync(version, cancellationToken);
        var routePath = GetVersionFilePath(version, "routes.json");
        var routeBytes = await File.ReadAllBytesAsync(routePath, cancellationToken);
        var matrixPath = MatrixWorker.MatrixPath(outputDirectory, version);
        var matrixBytes = await File.ReadAllBytesAsync(matrixPath, cancellationToken);
        var (inputHash, rows) = await InputCsvStore.ReadDeliveriesAsync(
            InputCsvStore.InputPath(inputCsvPath, version), cancellationToken);
        if (inputHash != input.InputSha256 || Convert.ToHexString(SHA256.HashData(matrixBytes)) != input.MatrixSha256)
            return Results.Problem("De invoer of matrix is gewijzigd.", statusCode: 409);
        using var routes = JsonDocument.Parse(routeBytes);
        using var matrix = JsonDocument.Parse(matrixBytes);
        var deliveries = rows.Select(row => new
        {
            row.CsvRecordNumber, row.Name, row.Street, row.HouseNumber, row.Postcode, row.Municipality,
            Products = row.Products
        }).ToArray();
        var currentRouteBytes = await File.ReadAllBytesAsync(routePath, cancellationToken);
        if ((await GetRouteStatusAsync(version, client, cancellationToken)).State != "completed" ||
            !routeBytes.AsSpan().SequenceEqual(currentRouteBytes))
            return Results.Problem("De routeberekening is gewijzigd.", statusCode: 409);
        return Results.Ok(new
        {
            Version = version,
            Routes = routes.RootElement.GetProperty("routes").Clone(),
            Locations = matrix.RootElement.GetProperty("metadata").GetProperty("locations").Clone(),
            Deliveries = deliveries
        });
    }
    catch (InvalidDataException exception) { return Results.Problem(exception.Message, statusCode: 409); }
    catch (FileNotFoundException) { return Results.Problem("De routegegevens ontbreken.", statusCode: 409); }
    catch (Exception exception) when (exception is HttpRequestException or IOException or UnauthorizedAccessException or TaskCanceledException or JsonException or InvalidOperationException or KeyNotFoundException or ArgumentException)
    {
        return Results.Problem("De PDF-invoer is niet beschikbaar of ongeldig.", statusCode: 503);
    }
})
.WithName("GetDriverPdfData")
.WithSummary("Haal de actuele gegevens voor chauffeur-PDF's op");

app.MapGet("/api/versions/{version}/driver-pdfs", async (string version, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetReviewStore(version) is null) return Results.NotFound();
    try
    {
        using var response = await client.GetAsync(new Uri(new Uri(pdfWorkerUrl), $"status/{Uri.EscapeDataString(version)}"), cancellationToken);
        if (!response.IsSuccessStatusCode) return Results.Problem("De PDF-status is niet beschikbaar.", statusCode: 503);
        return Results.Content(await response.Content.ReadAsStringAsync(cancellationToken), "application/json");
    }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException)
    {
        return Results.Problem("De PDF-status is niet beschikbaar.", statusCode: 503);
    }
})
.WithName("GetDriverPdfStatus")
.WithSummary("Bekijk de status van chauffeur-PDF's");

app.MapPost("/api/versions/{version}/driver-pdfs", async (string version, HttpRequest request, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetReviewStore(version) is null) return Results.NotFound();
    if (!HasAllowedJsonOrigin(request))
        return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try
    {
        if ((await GetRouteStatusAsync(version, client, cancellationToken)).State != "completed")
            return Results.Problem("Er is geen actuele voltooide routeberekening.", statusCode: 409);
        using var content = new StringContent(JsonSerializer.Serialize(new { version }), System.Text.Encoding.UTF8, "application/json");
        using var response = await client.PostAsync(new Uri(new Uri(pdfWorkerUrl), "start"), content, cancellationToken);
        if (response.StatusCode == System.Net.HttpStatusCode.Conflict)
            return Results.Conflict(new { detail = "Er loopt al een PDF-generatie." });
        if (!response.IsSuccessStatusCode)
        {
            app.Logger.LogWarning("De PDF-worker weigerde de aanvraag met HTTP-status {StatusCode}.", (int)response.StatusCode);
            return Results.Problem("De PDF-generatie is niet beschikbaar. Controleer de API- en PDF-workerlogs.", statusCode: 503);
        }
        return Results.Accepted($"/api/versions/{Uri.EscapeDataString(version)}/driver-pdfs", new MatrixStatus("running"));
    }
    catch (Exception exception) when (exception is HttpRequestException or IOException or UnauthorizedAccessException or TaskCanceledException or JsonException)
    {
        app.Logger.LogWarning("De PDF-generatie kon niet worden gestart ({ErrorType}).", exception.GetType().Name);
        return Results.Problem("De PDF-generatie is niet beschikbaar. Controleer de API- en PDF-workerlogs.", statusCode: 503);
    }
})
.WithName("CreateDriverPdfs")
.WithSummary("Start het maken van chauffeur-PDF's");

app.MapGet("/api/versions/{version}/route-maps", async (string version, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetReviewStore(version) is null) return Results.NotFound();
    try
    {
        using var response = await client.GetAsync(new Uri(new Uri(brokerUrl), $"route-maps/status/{Uri.EscapeDataString(version)}"), cancellationToken);
        if (!response.IsSuccessStatusCode) return Results.Problem("De status van de routekaarten is niet beschikbaar.", statusCode: 503);
        return Results.Content(await response.Content.ReadAsStringAsync(cancellationToken), "application/json");
    }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException)
    {
        return Results.Problem("De status van de routekaarten is niet beschikbaar.", statusCode: 503);
    }
})
.WithName("GetRouteMapStatus");

app.MapPost("/api/versions/{version}/route-maps", async (string version, HttpRequest request, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetReviewStore(version) is null) return Results.NotFound();
    if (!HasAllowedJsonOrigin(request))
        return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try
    {
        if ((await GetRouteStatusAsync(version, client, cancellationToken)).State != "completed")
            return Results.Problem("Er is geen actuele voltooide routeberekening.", statusCode: 409);
        using var response = await client.PostAsync(new Uri(new Uri(brokerUrl), $"route-maps/start/{Uri.EscapeDataString(version)}"), null, cancellationToken);
        if (response.StatusCode == System.Net.HttpStatusCode.Conflict)
            return Results.Conflict(new { detail = "Er worden al routekaarten gerenderd." });
        if (!response.IsSuccessStatusCode)
            return Results.Problem("De routekaarten konden niet worden gestart. Controleer de broker en container.", statusCode: 503);
        return Results.Accepted($"/api/versions/{Uri.EscapeDataString(version)}/route-maps", new MatrixStatus("running"));
    }
    catch (Exception exception) when (exception is HttpRequestException or IOException or UnauthorizedAccessException or TaskCanceledException or JsonException)
    {
        app.Logger.LogWarning("Routekaarten konden niet worden gestart ({ErrorType}).", exception.GetType().Name);
        return Results.Problem("De routekaarten konden niet worden gestart. Controleer de broker en container.", statusCode: 503);
    }
})
.WithName("CreateRouteMaps");

app.MapGet("/api/versions/{version}/routes", async (string version, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetReviewStore(version) is null) return Results.NotFound();
    try
    {
        var status = await GetRouteStatusAsync(version, client, cancellationToken);
        if (status.State != "completed") return Results.Problem("Er is geen actuele voltooide routeberekening.", statusCode: 409);
        var path = GetVersionFilePath(version, "routes.json");
        return Results.File(await File.ReadAllBytesAsync(path, cancellationToken), "application/json");
    }
    catch (Exception exception) when (exception is HttpRequestException or IOException or UnauthorizedAccessException or TaskCanceledException or JsonException)
    {
        return Results.Problem("De routes zijn niet beschikbaar.", statusCode: 503);
    }
})
.WithName("GetRoutes")
.WithSummary("Haal de actuele berekende routes op")
.Produces(StatusCodes.Status200OK, contentType: "application/json")
.ProducesProblem(StatusCodes.Status409Conflict)
.Produces(StatusCodes.Status404NotFound);

app.MapGet("/api/versions/{version}/route-geometry", async (string version, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetReviewStore(version) is null) return Results.NotFound();
    try
    {
        if ((await GetRouteStatusAsync(version, client, cancellationToken)).State != "completed")
            return Results.Problem("Er is geen actuele voltooide routeberekening.", statusCode: 409);
        using var geometryClient = new HttpClient { Timeout = TimeSpan.FromMinutes(10) };
        using var response = await geometryClient.GetAsync(new Uri(new Uri(routeWorkerUrl), $"geometry/{Uri.EscapeDataString(version)}"), cancellationToken);
        if (!response.IsSuccessStatusCode)
            return Results.Problem("De routegeometrie is niet beschikbaar. Controleer Valhalla en probeer opnieuw.", statusCode: 503);
        var geometry = await response.Content.ReadAsByteArrayAsync(cancellationToken);
        if ((await GetRouteStatusAsync(version, client, cancellationToken)).State != "completed")
            return Results.Problem("De routeberekening is gewijzigd tijdens het ophalen van de geometrie.", statusCode: 409);
        return Results.File(geometry, "application/geo+json");
    }
    catch (Exception exception) when (exception is HttpRequestException or IOException or UnauthorizedAccessException or TaskCanceledException or JsonException)
    {
        return Results.Problem("De routegeometrie is niet beschikbaar. Controleer Valhalla en probeer opnieuw.", statusCode: 503);
    }
})
.WithName("GetRouteGeometry")
.WithSummary("Haal de Valhalla-geometrie van actuele routes op")
.Produces(StatusCodes.Status200OK, contentType: "application/geo+json")
.ProducesProblem(StatusCodes.Status409Conflict)
.ProducesProblem(StatusCodes.Status503ServiceUnavailable)
.Produces(StatusCodes.Status404NotFound);

app.MapGet("/api/versions/{version}/address-check", async (string version, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetReviewStore(version) is null) return Results.NotFound();
    try
    {
        using var response = await client.GetAsync(new Uri(new Uri(brokerUrl), $"status/{Uri.EscapeDataString(version)}"), cancellationToken);
        if (!response.IsSuccessStatusCode) return Results.Problem("De adrescontrole is momenteel niet beschikbaar.", statusCode: 503);
        var status = await response.Content.ReadFromJsonAsync<AddressCheckStatus>(cancellationToken);
        if (status is null) return Results.Problem("De status van de adrescontrole is ongeldig.", statusCode: 502);
        if (status.State == "running" && status.Phase == "geocoding" && status.RunId is not null)
        {
            var progressPath = GetVersionFilePath(version, "address-check-progress.json");
            if (File.Exists(progressPath))
            {
                await using var stream = File.OpenRead(progressPath);
                var progress = await JsonSerializer.DeserializeAsync<AddressCheckProgress>(stream, new JsonSerializerOptions(JsonSerializerDefaults.Web), cancellationToken);
                if (progress is null || string.IsNullOrEmpty(progress.RunId))
                    return Results.Problem("De voortgang van de adrescontrole is ongeldig.", statusCode: 503);
                if (progress.RunId == status.RunId)
                {
                    if (progress.Completed is null || progress.Total is null || progress.Completed < 0 ||
                        progress.Total < 0 || progress.Completed > progress.Total)
                        return Results.Problem("De voortgang van de adrescontrole is ongeldig.", statusCode: 503);
                    status = status with { Completed = progress.Completed, Total = progress.Total };
                }
            }
        }
        return Results.Ok(status);
    }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException or IOException or UnauthorizedAccessException)
    {
        return Results.Problem("De status van de adrescontrole is niet beschikbaar.", statusCode: 503);
    }
});

app.MapPost("/api/versions/{version}/address-check", async (string version, HttpRequest request, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetReviewStore(version) is null) return Results.NotFound();
    if (!HasAllowedJsonOrigin(request))
    {
        return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    }
    try
    {
        var deliveries = await InputCsvStore.ReadEditableDeliveriesAsync(
            InputCsvStore.InputPath(inputCsvPath, version), cancellationToken);
        if (deliveries.Deliveries.Count == 0)
            return Results.Problem("Voeg eerst minstens één adres toe.", statusCode: 409);
        var currentReportPath = GetVersionFilePath(version, "address-check.json");
        if (File.Exists(currentReportPath))
        {
            var report = JsonSerializer.Deserialize<AddressCheckReport>(
                await File.ReadAllBytesAsync(currentReportPath, cancellationToken), new JsonSerializerOptions(JsonSerializerDefaults.Web))
                ?? throw new InvalidDataException("Het adrescontrolerapport is ongeldig.");
            if (string.Equals(report.InputSha256, deliveries.InputHash, StringComparison.OrdinalIgnoreCase))
                await GetReviewStore(version)!.GetAsync(cancellationToken);
        }
        using var photonResponse = await client.GetAsync(photonStatusUrl, cancellationToken);
        if (!photonResponse.IsSuccessStatusCode) return Results.Problem("De lokale geocoder is nog niet beschikbaar.", statusCode: 503);
        using var response = await client.PostAsync(new Uri(new Uri(brokerUrl), $"start/{Uri.EscapeDataString(version)}"), null, cancellationToken);
        if (response.StatusCode == System.Net.HttpStatusCode.Conflict)
            return Results.Conflict(new { detail = "Er loopt al een adrescontrole." });
        if (!response.IsSuccessStatusCode) return Results.Problem("De adrescontrole kon niet worden gestart.", statusCode: 503);
        return Results.Accepted($"/api/versions/{Uri.EscapeDataString(version)}/address-check", new AddressCheckStatus("running"));
    }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or IOException or UnauthorizedAccessException)
    {
        return Results.Problem("De lokale geocoder of adrescontrole is niet beschikbaar.", statusCode: 503);
    }
    catch (Exception exception) when (exception is JsonException or InvalidDataException)
    {
        return Results.Problem("Het adrescontrolerapport of de beoordeling is ongeldig.", statusCode: 409);
    }
});

app.MapPost("/api/versions", async (HttpRequest request, CancellationToken cancellationToken) =>
{
    if (!string.Equals(request.ContentType?.Split(';')[0].Trim(), "text/csv", StringComparison.OrdinalIgnoreCase))
    {
        return Results.Problem("Expected a text/csv request body.", statusCode: StatusCodes.Status415UnsupportedMediaType);
    }

    try
    {
        if (request.Query["name"].Count != 1)
            return Results.Problem("Geef één versienaam op.", statusCode: StatusCodes.Status400BadRequest);
        var version = await InputCsvStore.SaveAsync(request.Body, inputCsvPath, outputDirectory, reviewPath, request.Query["name"].ToString(), cancellationToken);
        return Results.Created($"/api/versions/{Uri.EscapeDataString(version)}", new { id = version });
    }
    catch (VersionAlreadyExistsException)
    {
        return Results.Problem("Deze versienaam of bijbehorende uitvoer bestaat al. Kies een andere naam.", statusCode: StatusCodes.Status409Conflict);
    }
    catch (InvalidDataException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status400BadRequest);
    }
    catch (IOException)
    {
        return Results.Problem("The input CSV could not be saved.", statusCode: StatusCodes.Status500InternalServerError);
    }
    catch (UnauthorizedAccessException)
    {
        return Results.Problem("The input directory is not writable by the API.", statusCode: StatusCodes.Status500InternalServerError);
    }
}).WithMetadata(new RequestSizeLimitAttribute(10 * 1024 * 1024));

app.MapPost("/api/geocode/search", async (PhotonSearchRequest body, HttpRequest request, HttpClient client, CancellationToken cancellationToken) =>
{
    if (!HasAllowedJsonOrigin(request))
        return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try { return Results.Ok(await SettingsStore.SearchAsync(client, new Uri(photonApiBaseUrl, UriKind.Absolute), body.Query, cancellationToken)); }
    catch (ArgumentException exception) { return Results.Problem(exception.Message, statusCode: StatusCodes.Status400BadRequest); }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException)
    {
        return Results.Problem("De lokale Photon-geocoder is niet beschikbaar.", statusCode: StatusCodes.Status502BadGateway);
    }
})
.WithName("SearchAddress")
.WithSummary("Search an address with the local geocoder")
.Produces<IReadOnlyList<StartLocation>>()
.ProducesProblem(StatusCodes.Status400BadRequest)
.ProducesProblem(StatusCodes.Status403Forbidden)
.ProducesProblem(StatusCodes.Status502BadGateway);

app.MapPost("/api/manual-versions", async (ManualPlanningRequest body, HttpRequest request, CancellationToken cancellationToken) =>
{
    if (!HasAllowedJsonOrigin(request))
        return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try
    {
        var (csv, records) = ManualInput.Build(body.Addresses);
        using var input = new MemoryStream(csv);
        var version = await InputCsvStore.SaveAsync(input, inputCsvPath, outputDirectory, reviewPath, body.Name ?? string.Empty, cancellationToken);
        try
        {
            var savedCsv = await File.ReadAllBytesAsync(InputCsvStore.InputPath(inputCsvPath, version), cancellationToken);
            await ManualInput.WriteSelectionsAsync(ManualInput.SelectionsPath(GetReviewFilePath(version)), new ManualSelections
            {
                InputSha256 = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(savedCsv)),
                Records = records
            }, cancellationToken);
        }
        catch
        {
            File.Delete(InputCsvStore.InputPath(inputCsvPath, version));
            throw;
        }
        return Results.Created($"/api/versions/{Uri.EscapeDataString(version)}", new { id = version });
    }
    catch (VersionAlreadyExistsException)
    {
        return Results.Problem("Deze versienaam of bijbehorende uitvoer bestaat al. Kies een andere naam.", statusCode: StatusCodes.Status409Conflict);
    }
    catch (Exception exception) when (exception is InvalidDataException or ArgumentException)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status400BadRequest);
    }
    catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
    {
        return Results.Problem("De invoer kon niet worden opgeslagen.", statusCode: StatusCodes.Status500InternalServerError);
    }
})
.WithMetadata(new RequestSizeLimitAttribute(2 * 1024 * 1024))
.WithName("CreateManualPlanning")
.WithSummary("Create a planning from manually entered addresses")
.Produces(StatusCodes.Status201Created)
.ProducesProblem(StatusCodes.Status400BadRequest)
.ProducesProblem(StatusCodes.Status403Forbidden)
.ProducesProblem(StatusCodes.Status409Conflict)
.ProducesProblem(StatusCodes.Status500InternalServerError);

app.MapGet("/api/versions/{version}/review", async (string version, CancellationToken cancellationToken) =>
{
    var store = GetReviewStore(version);
    if (store is null) return Results.NotFound();
    try
    {
        return Results.Ok(await store.GetAsync(cancellationToken));
    }
    catch (FileNotFoundException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status404NotFound);
    }
    catch (InvalidDataException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status409Conflict);
    }
    catch (JsonException)
    {
        return Results.Problem("The geocoding report or review file contains invalid JSON.", statusCode: StatusCodes.Status409Conflict);
    }
});

app.MapGet("/api/versions/{version}/osm-geometry", async (string version, CancellationToken cancellationToken) =>
{
    var store = GetReviewStore(version);
    if (store is null) return Results.NotFound();
    try
    {
        if (!(await store.GetAsync(cancellationToken)).ReadyForNextStep)
            return Results.Problem("Bevestig eerst voor alle adressen een locatie.", statusCode: 409);
        return Results.Content((await ReadOsmGeometryAsync(version, cancellationToken)).GetRawText(), "application/geo+json");
    }
    catch (FileNotFoundException)
    {
        return Results.Problem("Er is nog geen OSM-geometrie voor deze versie beschikbaar.", statusCode: 404);
    }
    catch (InvalidDataException exception)
    {
        return Results.Problem(exception.Message, statusCode: 409);
    }
    catch (JsonException)
    {
        return Results.Problem("De OSM-geometrie of het geocodingrapport is ongeldig.", statusCode: 409);
    }
});

app.MapGet("/api/versions/{version}/osm-geometry/status", async (string version, HttpClient client, CancellationToken cancellationToken) =>
{
    if (GetReviewStore(version) is null) return Results.NotFound();
    try
    {
        using var response = await client.GetAsync(new Uri(new Uri(brokerUrl), $"geometry/status/{Uri.EscapeDataString(version)}"), cancellationToken);
        if (!response.IsSuccessStatusCode) return Results.Problem("De status van de geometrie is niet beschikbaar.", statusCode: 503);
        var status = await response.Content.ReadFromJsonAsync<AddressCheckStatus>(cancellationToken);
        return status is null ? Results.Problem("De status van de geometrie is ongeldig.", statusCode: 502) : Results.Ok(status);
    }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or JsonException)
    {
        return Results.Problem("De status van de geometrie is niet beschikbaar.", statusCode: 503);
    }
});

app.MapPost("/api/versions/{version}/osm-geometry", async (string version, HttpRequest request, HttpClient client, CancellationToken cancellationToken) =>
{
    var store = GetReviewStore(version);
    if (store is null) return Results.NotFound();
    if (!HasAllowedJsonOrigin(request))
        return Results.Problem("Invalid request origin or content type.", statusCode: 403);
    try
    {
        if (!(await store.GetAsync(cancellationToken)).ReadyForNextStep)
            return Results.Problem("Bevestig eerst voor alle adressen een locatie.", statusCode: 409);
        using var response = await client.PostAsync(new Uri(new Uri(brokerUrl), $"geometry/start/{Uri.EscapeDataString(version)}"), null, cancellationToken);
        if (response.StatusCode == System.Net.HttpStatusCode.Conflict)
            return Results.Conflict(new { detail = "Er loopt al een adrescontrole of geometrie-extractie." });
        if (!response.IsSuccessStatusCode) return Results.Problem("De lokale geometrie kon niet worden gestart.", statusCode: 503);
        return Results.Accepted($"/api/versions/{Uri.EscapeDataString(version)}/osm-geometry/status", new AddressCheckStatus("running"));
    }
    catch (FileNotFoundException)
    {
        return Results.Problem("Het geocodingrapport ontbreekt.", statusCode: 404);
    }
    catch (InvalidDataException exception)
    {
        return Results.Problem(exception.Message, statusCode: 409);
    }
    catch (JsonException)
    {
        return Results.Problem("Het geocodingrapport of de review is ongeldig.", statusCode: 409);
    }
    catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException)
    {
        return Results.Problem("De geometrie-extractie is niet beschikbaar.", statusCode: 503);
    }
});

app.MapPost("/api/versions/{version}/review/{csvRecordNumber:int}/search", async (
    string version,
    int csvRecordNumber,
    PhotonSearchRequest request,
    CancellationToken cancellationToken) =>
{
    var store = GetReviewStore(version);
    if (store is null) return Results.NotFound();
    try
    {
        return Results.Ok(await store.SearchAsync(csvRecordNumber, request.Query, cancellationToken));
    }
    catch (FileNotFoundException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status404NotFound);
    }
    catch (KeyNotFoundException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status404NotFound);
    }
    catch (ArgumentException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status400BadRequest);
    }
    catch (HttpRequestException)
    {
        return Results.Problem("The local Photon geocoder is unavailable.", statusCode: StatusCodes.Status502BadGateway);
    }
    catch (JsonException)
    {
        return Results.Problem("The local Photon geocoder returned an invalid response.", statusCode: StatusCodes.Status502BadGateway);
    }
    catch (InvalidDataException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status409Conflict);
    }
});

app.MapPut("/api/versions/{version}/review/{csvRecordNumber:int}", async (
    string version,
    int csvRecordNumber,
    ReviewDecisionRequest request,
    CancellationToken cancellationToken) =>
{
    var store = GetReviewStore(version);
    if (store is null) return Results.NotFound();
    try
    {
        return Results.Ok(await store.UpdateAsync(csvRecordNumber, request, cancellationToken));
    }
    catch (FileNotFoundException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status404NotFound);
    }
    catch (KeyNotFoundException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status404NotFound);
    }
    catch (ArgumentException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status400BadRequest);
    }
    catch (InvalidDataException exception)
    {
        return Results.Problem(exception.Message, statusCode: StatusCodes.Status409Conflict);
    }
    catch (JsonException)
    {
        return Results.Problem("The geocoding report or review file contains invalid JSON.", statusCode: StatusCodes.Status409Conflict);
    }
});

await app.RunAsync();
return 0;