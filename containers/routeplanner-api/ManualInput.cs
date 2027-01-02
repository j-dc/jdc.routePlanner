using System.Text;
using System.Text.Json;

namespace RoutePlanner.Api;

/// <summary>One delivery that was entered by hand.</summary>
public sealed record ManualAddress
{
    public string? Name { get; init; }
    public string? Street { get; init; }
    public string? HouseNumber { get; init; }
    public string? Postcode { get; init; }
    public string? Municipality { get; init; }
    public string? Product { get; init; }
    public int Quantity { get; init; }
    /// <summary>The geocoder result chosen during entry; omit to leave the choice to the address check.</summary>
    public StartLocation? Location { get; init; }
}

/// <summary>A new planning built from manually entered deliveries.</summary>
public sealed record ManualPlanningRequest
{
    public string? Name { get; init; }
    public List<ManualAddress?>? Addresses { get; init; }
}

public sealed record ManualSelections
{
    public string InputSha256 { get; init; } = string.Empty;
    public Dictionary<int, GeocodingCandidate> Records { get; init; } = [];
}

public static class ManualInput
{
    public const int MaxAddresses = 1000;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    public static string SelectionsPath(string reviewFilePath) => Path.Combine(
        Path.GetDirectoryName(Path.GetFullPath(reviewFilePath))!,
        Path.GetFileName(reviewFilePath).Replace("address-review", "address-selections", StringComparison.Ordinal));

    public static (byte[] Csv, Dictionary<int, GeocodingCandidate> Selections) Build(IReadOnlyList<ManualAddress?>? addresses)
    {
        if (addresses is null || addresses.Count is 0 or > MaxAddresses)
            throw new InvalidDataException($"Geef 1 tot {MaxAddresses} adressen op.");
        var csv = new StringBuilder("naam;straat;huisnummer;postcode;plaats;product1;aantal1;product2;aantal2;product3;aantal3;product4;aantal4\r\n");
        var selections = new Dictionary<int, GeocodingCandidate>();
        for (var index = 0; index < addresses.Count; index++)
        {
            var number = index + 1;
            var address = addresses[index] ?? throw new InvalidDataException($"Adres {number} is leeg.");
            string Field(string? value, bool required)
            {
                var text = value?.Trim() ?? string.Empty;
                if (required && text.Length == 0)
                    throw new InvalidDataException($"Adres {number} mist een verplicht adresveld.");
                if (text.Length > 300 || text.Any(char.IsControl))
                    throw new InvalidDataException($"Adres {number} bevat een ongeldig of te lang veld.");
                return text;
            }
            var product = Field(address.Product, false);
            var quantity = product.Length == 0 && address.Quantity == 0 ? 1 : address.Quantity;
            if (quantity < 1 || (product.Length == 0 && quantity != 1))
                throw new InvalidDataException($"Adres {number} heeft geen geldig positief productaantal.");
            string[] fields =
            [
                Field(address.Name, false), Field(address.Street, true), Field(address.HouseNumber, true),
                Field(address.Postcode, true), Field(address.Municipality, true), product,
                quantity.ToString(System.Globalization.CultureInfo.InvariantCulture),
                "", "0", "", "0", "", "0"
            ];
            csv.AppendJoin(';', fields.Select(field => $"\"{field.Replace("\"", "\"\"")}\"")).Append("\r\n");
            if (address.Location is { } location)
            {
                SettingsStore.ValidateStartLocation(location);
                // CSV record 1 is the header.
                selections[index + 2] = ToCandidate(location);
            }
        }
        return (new UTF8Encoding(false).GetBytes(csv.ToString()), selections);
    }

    public static async Task WriteSelectionsAsync(string path, ManualSelections selections, CancellationToken cancellationToken)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temporaryPath = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            await File.WriteAllTextAsync(temporaryPath, JsonSerializer.Serialize(selections, JsonOptions), cancellationToken);
            File.Move(temporaryPath, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temporaryPath)) File.Delete(temporaryPath);
        }
    }

    public static async Task<ManualSelections?> ReadSelectionsAsync(string path, CancellationToken cancellationToken)
    {
        if (!File.Exists(path)) return null;
        return JsonSerializer.Deserialize<ManualSelections>(await File.ReadAllBytesAsync(path, cancellationToken), JsonOptions);
    }

    private static GeocodingCandidate ToCandidate(StartLocation location)
    {
        var osmType = location.OsmType?.ToUpperInvariant();
        return new GeocodingCandidate
        {
            CandidateId = osmType is "N" or "W" or "R" && location.OsmId > 0
                ? $"{osmType}/{location.OsmId}"
                : FormattableString.Invariant($"photon/{location.Latitude:R}/{location.Longitude:R}"),
            Name = location.Label,
            Street = location.Street,
            HouseNumber = location.HouseNumber,
            Postcode = location.Postcode,
            Municipality = location.Municipality,
            CountryCode = "BE",
            DiscoveryMethod = "manual_search",
            HouseNumberMatchMode = "manual_search",
            GeometryIsValid = true,
            Longitude = location.Longitude,
            Latitude = location.Latitude
        };
    }
}
