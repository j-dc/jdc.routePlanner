using System.Text;
using System.Globalization;
using System.Text.RegularExpressions;
using System.Security.Cryptography;
using Microsoft.VisualBasic.FileIO;

namespace RoutePlanner.Api;

public sealed record DeliveryCsvRow(
    int CsvRecordNumber, string Name, string Street, string HouseNumber, string Postcode,
    string Municipality, int PackageCount, string Bellen, string RemarkUpper, string RemarkLower);

public sealed class VersionAlreadyExistsException : Exception { }

public static class InputCsvStore
{
    private static readonly SemaphoreSlim VersionGate = new(1, 1);
    private static readonly string[] ExpectedHeaders =
    [
        "rit", "naam", "straat", "nr.", "postcode", "gemeente",
        "aantal", "bellen", "Opmerking", "opmerking", "klas"
    ];

    public static bool IsVersion(string version) => version == "legacy" || IsNewVersionName(version);

    public static bool IsNewVersionName(string? version) =>
        version is not null &&
        Regex.IsMatch(version, @"\A[A-Za-z0-9](?:[A-Za-z0-9 _-]{0,62}[A-Za-z0-9])?\z", RegexOptions.CultureInvariant) &&
        !Regex.IsMatch(version, @"\A(?:new|legacy|con|prn|aux|nul|com[1-9]|lpt[1-9])\z",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    public static string InputPath(string inputPath, string version) => version == "legacy"
        ? inputPath
        : Path.Combine(Path.GetDirectoryName(Path.GetFullPath(inputPath))!, $"ritten-{version}.csv");

    public static string[] ListVersions(string inputPath)
    {
        var directory = Path.GetDirectoryName(Path.GetFullPath(inputPath))!;
        if (!Directory.Exists(directory)) return [];
        var versions = Directory.EnumerateFiles(directory, "ritten-*.csv")
            .Select(path => Path.GetFileName(path)[7..^4])
            .Where(version => version != "legacy" && IsVersion(version))
            .OrderDescending(StringComparer.Ordinal)
            .ToList();
        if (File.Exists(inputPath)) versions.Add("legacy");
        return versions.ToArray();
    }

    public static bool VersionExists(string inputPath, string version) =>
        IsVersion(version) && ListVersions(inputPath).Contains(version, StringComparer.Ordinal);

    public static async Task<(string Hash, Dictionary<int, int> Counts, Dictionary<int, string> RouteLabels)> ReadPackageCountsAsync(
        string path, int capacity, CancellationToken cancellationToken)
    {
        var (hash, rows, labels) = await ReadDeliveriesAsync(path, capacity, cancellationToken);
        return (hash, rows.ToDictionary(row => row.CsvRecordNumber, row => row.PackageCount), labels);
    }

    public static async Task<(string Hash, List<DeliveryCsvRow> Rows, Dictionary<int, string> RouteLabels)> ReadDeliveriesAsync(
        string path, int capacity, CancellationToken cancellationToken)
    {
        var bytes = await File.ReadAllBytesAsync(path, cancellationToken);
        string csv;
        try { csv = new UTF8Encoding(false, true).GetString(bytes).TrimStart('\uFEFF'); }
        catch (DecoderFallbackException) { throw new InvalidDataException("De invoer-CSV moet UTF-8 gebruiken."); }
        using var parser = new TextFieldParser(new StringReader(csv))
        {
            TextFieldType = FieldType.Delimited,
            HasFieldsEnclosedInQuotes = true,
            TrimWhiteSpace = false
        };
        parser.SetDelimiters(";");
        try
        {
            if (parser.EndOfData || !ExpectedHeaders.SequenceEqual(parser.ReadFields() ?? []))
                throw new InvalidDataException("De invoer-CSV heeft een ongeldige kolomindeling.");
            var rows = new List<DeliveryCsvRow>();
            var routeLabels = new Dictionary<int, string>();
            var recordNumber = 1;
            while (!parser.EndOfData)
            {
                var fields = parser.ReadFields();
                recordNumber++;
                if (fields is null || fields.Length != ExpectedHeaders.Length)
                    throw new InvalidDataException($"CSV-record {recordNumber} heeft geen geldig positief aantal pakketten.");
                var count = ParsePackageCount(fields[6], recordNumber);
                if (count > capacity)
                    throw new InvalidDataException($"CSV-record {recordNumber} bevat meer pakketten dan de capaciteit.");
                rows.Add(new DeliveryCsvRow(recordNumber, fields[1], fields[2], fields[3], fields[4], fields[5],
                    count, fields[7], fields[8], fields[9]));
                routeLabels.Add(recordNumber, fields[0].Trim());
            }
            if (rows.Count == 0) throw new InvalidDataException("De invoer-CSV bevat geen leveringen.");
            return (Convert.ToHexString(SHA256.HashData(bytes)), rows, routeLabels);
        }
        catch (MalformedLineException)
        {
            throw new InvalidDataException("De invoer-CSV bevat een ongeldig record.");
        }
    }

    public static async Task<string> SaveAsync(
        Stream input, string inputPath, string outputDirectory, string reviewPath, string version, CancellationToken cancellationToken)
    {
        if (!IsNewVersionName(version))
            throw new InvalidDataException("Kies een geldige versienaam van maximaal 64 tekens: letters zonder accenten, cijfers, spaties, koppeltekens en underscores. Begin en eindig met een letter of cijfer; gereserveerde namen zijn niet toegestaan.");
        using var buffer = new MemoryStream();
        var chunk = new byte[8192];
        int read;
        while ((read = await input.ReadAsync(chunk, cancellationToken)) > 0)
        {
            if (buffer.Length + read > 10 * 1024 * 1024)
            {
                throw new InvalidDataException("The input CSV exceeds 10 MB.");
            }
            buffer.Write(chunk, 0, read);
        }

        string csv;
        try
        {
            csv = new UTF8Encoding(false, true).GetString(buffer.ToArray()).TrimStart('\uFEFF');
        }
        catch (DecoderFallbackException)
        {
            throw new InvalidDataException("The input CSV must use UTF-8 encoding.");
        }

        using var parser = new TextFieldParser(new StringReader(csv))
        {
            TextFieldType = FieldType.Delimited,
            HasFieldsEnclosedInQuotes = true,
            TrimWhiteSpace = false
        };
        parser.SetDelimiters(";");
        try
        {
            if (parser.EndOfData || !ExpectedHeaders.SequenceEqual(parser.ReadFields() ?? []))
            {
                throw new InvalidDataException("The input CSV header does not match the required schema.");
            }
            var recordNumber = 1;
            while (!parser.EndOfData)
            {
                recordNumber++;
                var fields = parser.ReadFields();
                if (fields is null || fields.Length != ExpectedHeaders.Length)
                {
                    throw new InvalidDataException($"CSV record {recordNumber} has an incorrect number of fields.");
                }
                if (fields.Skip(2).Take(4).Any(string.IsNullOrWhiteSpace))
                {
                    throw new InvalidDataException($"CSV record {recordNumber} is missing a required address field.");
                }
                ParsePackageCount(fields[6], recordNumber);
            }

            if (recordNumber == 1)
            {
                throw new InvalidDataException("The input CSV must contain at least one delivery.");
            }
        }
        catch (MalformedLineException)
        {
            throw new InvalidDataException("The input CSV contains a malformed record.");
        }

        var directory = Path.GetDirectoryName(Path.GetFullPath(inputPath))!;
        var temporaryPath = Path.Combine(directory, $".input-{Guid.NewGuid():N}.tmp");
        try
        {
            await File.WriteAllTextAsync(temporaryPath, csv, new UTF8Encoding(false), cancellationToken);
            await VersionGate.WaitAsync(cancellationToken);
            try
            {
                var existingInput = ListVersions(inputPath).Any(name => string.Equals(name, version, StringComparison.OrdinalIgnoreCase));
                var existingOutput = Directory.Exists(outputDirectory) && Directory.EnumerateDirectories(outputDirectory)
                    .Any(path => string.Equals(Path.GetFileName(path), version, StringComparison.OrdinalIgnoreCase));
                var reviewDirectory = Path.GetDirectoryName(Path.GetFullPath(reviewPath))!;
                var existingReview = Directory.Exists(reviewDirectory) && Directory.EnumerateFiles(reviewDirectory, "address-review-*.json")
                    .Any(path => string.Equals(Path.GetFileName(path), $"address-review-{version}.json", StringComparison.OrdinalIgnoreCase));
                if (existingInput || existingOutput || existingReview) throw new VersionAlreadyExistsException();
                try { File.Move(temporaryPath, InputPath(inputPath, version)); }
                catch (IOException) when (File.Exists(InputPath(inputPath, version))) { throw new VersionAlreadyExistsException(); }
                return version;
            }
            finally { VersionGate.Release(); }
        }
        finally
        {
            if (File.Exists(temporaryPath)) File.Delete(temporaryPath);
        }
    }

    private static int ParsePackageCount(string value, int recordNumber)
    {
        if (!int.TryParse(value.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var count) || count < 1)
            throw new InvalidDataException($"CSV-record {recordNumber} heeft geen geldig positief aantal pakketten.");
        return count;
    }
}