using System.Security.Cryptography;
using System.Text.Json;

namespace RoutePlanner.Api;

public sealed record AddressCheckReuseDocument(
    string InputSha256, string SourceInputSha256, string SourceReportSha256,
    string PreviousReviewFingerprint, Dictionary<int, int> Records);

public static class AddressCheckReuse
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    public static async Task<AddressCheckReuseDocument?> PrepareAsync(
        string inputPath, string reportPath, string reusePath, ReplaceDeliveriesRequest request,
        CancellationToken cancellationToken)
    {
        var current = await InputCsvStore.ReadEditableDeliveriesAsync(inputPath, cancellationToken);
        if (!string.Equals(current.InputHash, request.InputHash, StringComparison.OrdinalIgnoreCase))
            throw new StaleInputException();
        var ids = request.Deliveries?.Where(delivery => delivery?.CsvRecordNumber is not null)
            .Select(delivery => delivery.CsvRecordNumber!.Value).ToArray() ?? [];
        if (ids.Distinct().Count() != ids.Length ||
            ids.Any(id => !current.Deliveries.Any(delivery => delivery.CsvRecordNumber == id)))
            throw new InvalidDataException("De identificatie van een levering is ongeldig. Laad de planning opnieuw.");
        if (!File.Exists(reportPath)) return null;

        var reportBytes = await File.ReadAllBytesAsync(reportPath, cancellationToken);
        var report = JsonSerializer.Deserialize<AddressCheckReport>(reportBytes, Options)
            ?? throw new InvalidDataException("Het adrescontrolerapport is ongeldig.");
        var reportHash = Convert.ToHexString(SHA256.HashData(reportBytes));
        Dictionary<int, int> previousIds;
        string sourceInputHash;
        string fingerprint;
        if (string.Equals(report.InputSha256, current.InputHash, StringComparison.OrdinalIgnoreCase))
        {
            var inputBytes = await File.ReadAllBytesAsync(inputPath, cancellationToken);
            fingerprint = Convert.ToHexString(SHA256.HashData([.. reportBytes, .. inputBytes]));
            sourceInputHash = current.InputHash;
            previousIds = current.Deliveries.ToDictionary(row => row.CsvRecordNumber, row => row.CsvRecordNumber);
        }
        else if (File.Exists(reusePath))
        {
            var previous = JsonSerializer.Deserialize<AddressCheckReuseDocument>(
                await File.ReadAllBytesAsync(reusePath, cancellationToken), Options);
            if (previous is null || !string.Equals(previous.InputSha256, current.InputHash, StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(previous.SourceReportSha256, reportHash, StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(previous.SourceInputSha256, report.InputSha256, StringComparison.OrdinalIgnoreCase))
                return null;
            previousIds = previous.Records;
            sourceInputHash = previous.SourceInputSha256;
            fingerprint = previous.PreviousReviewFingerprint;
        }
        else return null;

        var records = new Dictionary<int, int>();
        var currentById = current.Deliveries.ToDictionary(row => row.CsvRecordNumber, row => row.Delivery);
        if (request.Deliveries is not null)
            for (var index = 0; index < request.Deliveries.Count; index++)
            {
                var delivery = request.Deliveries[index];
                if (delivery?.CsvRecordNumber is not int id || !previousIds.TryGetValue(id, out var sourceId))
                    continue;
                var old = currentById[id];
                if (string.Equals(old.Street.Trim(), delivery.Street?.Trim(), StringComparison.Ordinal) &&
                    string.Equals(old.HouseNumber.Trim(), delivery.HouseNumber?.Trim(), StringComparison.Ordinal) &&
                    string.Equals(old.Postcode.Trim(), delivery.Postcode?.Trim(), StringComparison.Ordinal) &&
                    string.Equals(old.Municipality.Trim(), delivery.Municipality?.Trim(), StringComparison.Ordinal))
                    records[index + 2] = sourceId;
            }
        return new AddressCheckReuseDocument("", sourceInputHash, reportHash, fingerprint, records);
    }

    public static async Task WriteAsync(string path, AddressCheckReuseDocument document, CancellationToken cancellationToken)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temporary = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            await File.WriteAllTextAsync(temporary, JsonSerializer.Serialize(document, Options), cancellationToken);
            File.Move(temporary, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temporary)) File.Delete(temporary);
        }
    }
}
