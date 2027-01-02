using System.Text;
using System.Globalization;
using System.Text.RegularExpressions;
using System.Security.Cryptography;
using Microsoft.VisualBasic.FileIO;

namespace RoutePlanner.Api;

public sealed class VersionAlreadyExistsException : Exception { }
public sealed class StaleInputException : Exception { }

public static class InputCsvStore
{
    private static readonly SemaphoreSlim VersionGate = new(1, 1);
    private static readonly string[] ExpectedHeaders =
    [
        "naam", "straat", "huisnummer", "postcode", "plaats",
        "product1", "aantal1", "product2", "aantal2",
        "product3", "aantal3", "product4", "aantal4"
    ];
    private static readonly string[] LegacyHeaders =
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
            .Select(path => new
            {
                Version = Path.GetFileName(path)[7..^4],
                ModifiedAtUtc = File.GetLastWriteTimeUtc(path)
            })
            .Where(item => item.Version != "legacy" && IsVersion(item.Version))
            .OrderByDescending(item => item.ModifiedAtUtc)
            .ThenByDescending(item => item.Version, StringComparer.Ordinal)
            .Select(item => item.Version)
            .ToList();
        if (File.Exists(inputPath)) versions.Add("legacy");
        return versions.ToArray();
    }

    public static bool VersionExists(string inputPath, string version) =>
        IsVersion(version) && ListVersions(inputPath).Contains(version, StringComparer.Ordinal);

    public static async Task<(string Hash, Dictionary<int, int> Counts)> ReadDeliveryCountsAsync(
        string path, CancellationToken cancellationToken)
    {
        var (hash, rows) = await ReadDeliveriesAsync(path, cancellationToken);
        return (hash, rows.ToDictionary(row => row.CsvRecordNumber, _ => 1));
    }

    public static async Task<(string Hash, List<DeliveryCsvRow> Rows)> ReadDeliveriesAsync(
        string path, CancellationToken cancellationToken)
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
            var headers = parser.EndOfData ? [] : parser.ReadFields() ?? [];
            if (!TryGetSchema(headers, out var legacy))
                throw new InvalidDataException("De invoer-CSV heeft een ongeldige kolomindeling.");
            var rows = new List<DeliveryCsvRow>();
            var recordNumber = 1;
            while (!parser.EndOfData)
            {
                var fields = parser.ReadFields();
                recordNumber++;
                if (fields is null || fields.Length != headers.Length)
                    throw new InvalidDataException($"CSV-record {recordNumber} heeft een ongeldig aantal kolommen.");
                var delivery = ParseDelivery(fields, recordNumber, legacy);
                rows.Add(new DeliveryCsvRow(recordNumber, delivery.Name, delivery.Street, delivery.HouseNumber,
                    delivery.Postcode, delivery.Municipality, GetProducts(delivery)));
            }
            if (rows.Count == 0) throw new InvalidDataException("De invoer-CSV bevat geen leveringen.");
            return (Convert.ToHexString(SHA256.HashData(bytes)), rows);
        }
        catch (MalformedLineException)
        {
            throw new InvalidDataException("De invoer-CSV bevat een ongeldig record.");
        }
    }

    public static async Task<DeliveryListResponse> ReadEditableDeliveriesAsync(string path, CancellationToken cancellationToken)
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
            var headers = parser.EndOfData ? [] : parser.ReadFields() ?? [];
            if (!TryGetSchema(headers, out var legacy))
                throw new InvalidDataException("De invoer-CSV heeft een ongeldige kolomindeling.");
            var deliveries = new List<DeliveryInputRecord>();
            var recordNumber = 1;
            while (!parser.EndOfData)
            {
                var fields = parser.ReadFields();
                recordNumber++;
                if (fields is null || fields.Length != headers.Length)
                    throw new InvalidDataException($"CSV-record {recordNumber} heeft een ongeldig aantal kolommen.");
                deliveries.Add(new DeliveryInputRecord(recordNumber, ParseDelivery(fields, recordNumber, legacy)));
            }
            return new DeliveryListResponse(Convert.ToHexString(SHA256.HashData(bytes)), deliveries);
        }
        catch (MalformedLineException)
        {
            throw new InvalidDataException("De invoer-CSV bevat een ongeldig record.");
        }
    }

    public static async Task<DeliveryListResponse> ReplaceDeliveriesAsync(
        string inputPath, string version, ReplaceDeliveriesRequest request, CancellationToken cancellationToken,
        Func<string, CancellationToken, Task>? beforeReplace = null)
    {
        if (!IsVersion(version) || !VersionExists(inputPath, version))
            throw new FileNotFoundException("De routeplanning bestaat niet.");
        if (request.Deliveries is null || request.Deliveries.Count == 0)
            throw new InvalidDataException("Een planning moet minstens één levering bevatten.");

        var productCount = Math.Max(4, request.Deliveries.Where(delivery => delivery is not null)
            .Select(delivery => GetProducts(delivery).Length).DefaultIfEmpty(0).Max());
        var csv = new StringBuilder().AppendJoin(';', GetHeaders(productCount)).Append("\r\n");
        foreach (var (delivery, index) in request.Deliveries.Select((delivery, index) => (delivery, index)))
        {
            if (delivery is null)
                throw new InvalidDataException($"Levering {index + 1} is ongeldig.");
            var addressFields = new[] { delivery.Street, delivery.HouseNumber, delivery.Postcode, delivery.Municipality };
            if (addressFields.Any(string.IsNullOrWhiteSpace))
                throw new InvalidDataException($"Levering {index + 1} mist een verplicht adresveld.");
            if (GetProducts(delivery).Any(product => product is null || product.Product is null))
                throw new InvalidDataException($"Levering {index + 1} bevat een ongeldig productveld.");
            if (delivery.Products is { } supplied)
            {
                ProductQuantity[] oldFields =
                [
                    new(delivery.Product1, delivery.Quantity1), new(delivery.Product2, delivery.Quantity2),
                    new(delivery.Product3, delivery.Quantity3), new(delivery.Product4, delivery.Quantity4)
                ];
                if (oldFields.Any(product => !string.IsNullOrEmpty(product.Product) || product.Quantity != 0) &&
                    oldFields.Where((product, productIndex) =>
                        product != (productIndex < supplied.Length ? supplied[productIndex] : new ProductQuantity("", 0))).Any())
                    throw new InvalidDataException($"Levering {index + 1} bevat tegenstrijdige productgegevens. Laad de planning opnieuw.");
            }
            var normalizedDelivery = NormalizeEmptyProducts(delivery);
            var products = GetProducts(normalizedDelivery);
            ValidateProducts(products, index + 1);
            var fields = GetFields(normalizedDelivery, productCount);
            if (fields.Any(field => field is null))
                throw new InvalidDataException($"Levering {index + 1} bevat een ongeldig leeg veld.");
            csv.AppendJoin(';', fields.Select(EscapeCsvField)).Append("\r\n");
        }

        var bytes = new UTF8Encoding(false).GetBytes(csv.ToString());
        if (bytes.Length > 10 * 1024 * 1024)
            throw new InvalidDataException("De invoer-CSV mag maximaal 10 MB groot zijn.");

        await VersionGate.WaitAsync(cancellationToken);
        try
        {
            var path = InputPath(inputPath, version);
            var currentBytes = await File.ReadAllBytesAsync(path, cancellationToken);
            var currentHash = Convert.ToHexString(SHA256.HashData(currentBytes));
            if (!string.Equals(currentHash, request.InputHash, StringComparison.OrdinalIgnoreCase))
                throw new StaleInputException();
            if (request.Deliveries.Any(delivery => delivery.Products is null))
            {
                var existing = await ReadEditableDeliveriesAsync(path, cancellationToken);
                if (existing.Deliveries.Any(record => GetProducts(record.Delivery).Skip(4)
                    .Any(product => !string.IsNullOrWhiteSpace(product.Product) || product.Quantity != 0)))
                    throw new InvalidDataException("Deze planning bevat extra producten. Gebruik een bijgewerkte toepassing om gegevensverlies te voorkomen.");
            }

            var directory = Path.GetDirectoryName(Path.GetFullPath(path))!;
            var temporaryPath = Path.Combine(directory, $".input-{Guid.NewGuid():N}.tmp");
            try
            {
                await File.WriteAllBytesAsync(temporaryPath, bytes, cancellationToken);
                if (beforeReplace is not null)
                    await beforeReplace(Convert.ToHexString(SHA256.HashData(bytes)), cancellationToken);
                File.Move(temporaryPath, path, overwrite: true);
            }
            finally
            {
                if (File.Exists(temporaryPath)) File.Delete(temporaryPath);
            }
        }
        finally { VersionGate.Release(); }

        return await ReadEditableDeliveriesAsync(InputPath(inputPath, version), cancellationToken);
    }

    private static string EscapeCsvField(string field) =>
        field.IndexOfAny([';', '"', '\r', '\n']) >= 0
            ? $"\"{field.Replace("\"", "\"\"")}\""
            : field;

    public static bool TryGetSchema(string[] headers, out bool legacy)
    {
        legacy = LegacyHeaders.SequenceEqual(headers, StringComparer.Ordinal);
        if (legacy) return true;
        if (headers.Length < ExpectedHeaders.Length || (headers.Length - 5) % 2 != 0) return false;
        return GetHeaders((headers.Length - 5) / 2).SequenceEqual(headers, StringComparer.Ordinal);
    }

    public static (int Street, int HouseNumber, int Postcode, int Municipality) GetAddressColumnIndexes(string[] headers)
    {
        if (TryGetSchema(headers, out var legacy) && !legacy) return (1, 2, 3, 4);
        if (LegacyHeaders.SequenceEqual(headers, StringComparer.Ordinal)) return (2, 3, 4, 5);
        throw new InvalidDataException("De invoer-CSV heeft een ongeldige kolomindeling.");
    }

    private static DeliveryInputRequest ParseDelivery(string[] fields, int recordNumber, bool legacy)
    {
        if (legacy)
        {
            var oldQuantity = ParsePositiveCount(fields[6], recordNumber);
            return new DeliveryInputRequest
            {
                Name = fields[1],
                Street = fields[2],
                HouseNumber = fields[3],
                Postcode = fields[4],
                Municipality = fields[5],
                Product1 = "Pakket",
                Quantity1 = oldQuantity
            };
        }

        var products = Enumerable.Range(0, (fields.Length - 5) / 2)
            .Select(index => new ProductQuantity(fields[5 + 2 * index], ParseProductQuantity(fields[6 + 2 * index], recordNumber)))
            .ToArray();
        var delivery = new DeliveryInputRequest
        {
            Name = fields[0],
            Street = fields[1],
            HouseNumber = fields[2],
            Postcode = fields[3],
            Municipality = fields[4],
            Product1 = products[0].Product, Quantity1 = products[0].Quantity,
            Product2 = products[1].Product, Quantity2 = products[1].Quantity,
            Product3 = products[2].Product, Quantity3 = products[2].Quantity,
            Product4 = products[3].Product, Quantity4 = products[3].Quantity,
            Products = products.Length > 4 ? products : null
        };
        if (new[] { delivery.Street, delivery.HouseNumber, delivery.Postcode, delivery.Municipality }
            .Any(string.IsNullOrWhiteSpace))
            throw new InvalidDataException($"CSV-record {recordNumber} mist een verplicht adresveld.");
        var normalizedDelivery = NormalizeEmptyProducts(delivery);
        ValidateProducts(GetProducts(normalizedDelivery), recordNumber);
        return normalizedDelivery;
    }

    private static DeliveryInputRequest NormalizeEmptyProducts(DeliveryInputRequest delivery) =>
        GetProducts(delivery).All(product => string.IsNullOrWhiteSpace(product.Product) && product.Quantity == 0)
            ? delivery.Products is null
                ? delivery with { Quantity1 = 1 }
                : delivery with { Quantity1 = 1, Products = [new ProductQuantity("", 1), .. delivery.Products.Skip(1)] }
            : delivery;

    public static ProductQuantity[] GetProducts(DeliveryInputRequest delivery) => delivery.Products ??
    [
        new(delivery.Product1, delivery.Quantity1),
        new(delivery.Product2, delivery.Quantity2),
        new(delivery.Product3, delivery.Quantity3),
        new(delivery.Product4, delivery.Quantity4)
    ];

    private static string[] GetHeaders(int productCount) =>
        [.. ExpectedHeaders.Take(5), .. Enumerable.Range(1, productCount).SelectMany(index => new[] { $"product{index}", $"aantal{index}" })];

    private static string[] GetFields(DeliveryInputRequest delivery, int productCount)
    {
        var products = GetProducts(delivery);
        return [delivery.Name, delivery.Street, delivery.HouseNumber, delivery.Postcode, delivery.Municipality,
            .. Enumerable.Range(0, productCount).SelectMany(index => index < products.Length
                ? new[] { products[index].Product, products[index].Quantity.ToString(CultureInfo.InvariantCulture) }
                : new[] { "", "0" })];
    }

    private static void ValidateProducts(ProductQuantity[] products, int recordNumber)
    {
        long total = 0;
        long namedTotal = 0;
        var hasNamedProduct = false;
        foreach (var (item, index) in products.Select((item, index) => (item, index)))
        {
            var (product, quantity) = item;
            if (quantity < 0)
                throw new InvalidDataException($"Levering {recordNumber} bevat een ongeldig negatief productaantal.");
            if (product is null)
                throw new InvalidDataException($"Levering {recordNumber} bevat een ongeldig productveld.");
            if (quantity > 0 && string.IsNullOrWhiteSpace(product) && !(index == 0 && quantity == 1))
                throw new InvalidDataException($"Levering {recordNumber} heeft een productaantal zonder productnaam.");
            if (product.Length > 300 || product.Any(char.IsControl))
                throw new InvalidDataException($"Levering {recordNumber} bevat een ongeldige productnaam.");
            total += quantity;
            if (!string.IsNullOrWhiteSpace(product))
            {
                hasNamedProduct = true;
                namedTotal += quantity;
            }
        }
        if (total < 1 || (hasNamedProduct && namedTotal < 1))
            throw new InvalidDataException($"Levering {recordNumber} moet minstens één product bevatten.");
    }

    private static int ParseProductQuantity(string value, int recordNumber)
    {
        if (string.IsNullOrWhiteSpace(value)) return 0;
        if (!int.TryParse(value.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var quantity) || quantity < 0)
            throw new InvalidDataException($"CSV-record {recordNumber} bevat een ongeldig productaantal.");
        return quantity;
    }

    private static int ParsePositiveCount(string value, int recordNumber)
    {
        if (!int.TryParse(value.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var count) || count < 1)
            throw new InvalidDataException($"CSV-record {recordNumber} heeft geen geldig positief productaantal.");
        return count;
    }

    public static async Task<string> CreateEmptyAsync(
        string inputPath, string outputDirectory, string reviewPath, string version, CancellationToken cancellationToken)
    {
        await using var input = new MemoryStream(Encoding.UTF8.GetBytes(string.Join(';', ExpectedHeaders) + "\r\n"));
        return await SaveAsync(input, inputPath, outputDirectory, reviewPath, version, cancellationToken, allowEmpty: true);
    }

    public static async Task<string> SaveAsync(
        Stream input, string inputPath, string outputDirectory, string reviewPath, string version,
        CancellationToken cancellationToken, bool allowEmpty = false)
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
        var deliveries = new List<DeliveryInputRequest>();
        var productCount = 4;
        try
        {
            var headers = parser.EndOfData ? [] : parser.ReadFields() ?? [];
            if (!TryGetSchema(headers, out var legacy))
            {
                throw new InvalidDataException("The input CSV header does not match the required schema.");
            }
            var recordNumber = 1;
            while (!parser.EndOfData)
            {
                recordNumber++;
                var fields = parser.ReadFields();
                if (fields is null || fields.Length != headers.Length)
                {
                    throw new InvalidDataException($"CSV record {recordNumber} has an incorrect number of fields.");
                }
                var delivery = ParseDelivery(fields, recordNumber, legacy);
                deliveries.Add(delivery);
                productCount = Math.Max(productCount, GetProducts(delivery).Length);
            }

            if (recordNumber == 1 && !allowEmpty)
            {
                throw new InvalidDataException("The input CSV must contain at least one delivery.");
            }
        }
        catch (MalformedLineException)
        {
            throw new InvalidDataException("The input CSV contains a malformed record.");
        }

        var normalizedCsv = new StringBuilder().AppendJoin(';', GetHeaders(productCount)).Append("\r\n");
        foreach (var delivery in deliveries)
            normalizedCsv.AppendJoin(';', GetFields(delivery, productCount).Select(EscapeCsvField)).Append("\r\n");

        var directory = Path.GetDirectoryName(Path.GetFullPath(inputPath))!;
        var temporaryPath = Path.Combine(directory, $".input-{Guid.NewGuid():N}.tmp");
        try
        {
            await File.WriteAllTextAsync(temporaryPath, normalizedCsv.ToString(), new UTF8Encoding(false), cancellationToken);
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

}