using System.Text.Json;

namespace RoutePlanner.Api;

public sealed class ProductSetStore(string reviewPath, string outputDirectory)
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);
    private readonly SemaphoreSlim gate = new(1, 1);
    private readonly string catalogPath = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(reviewPath))!, "product-sets.json");

    public async Task<ProductSetResponse[]> ListAsync(CancellationToken cancellationToken)
    {
        await gate.WaitAsync(cancellationToken);
        try { return await ReadCatalogAsync(cancellationToken); }
        finally { gate.Release(); }
    }

    public async Task<ProductSetResponse> SaveAsync(string? id, SaveProductSetRequest request, CancellationToken cancellationToken)
    {
        var name = request.Name?.Trim() ?? "";
        var products = request.Products;
        if (name.Length is 0 or > 300 || name.Any(char.IsControl) || products is null ||
            products.Any(product => string.IsNullOrWhiteSpace(product) || product.Length > 300 || product.Any(char.IsControl)))
            throw new InvalidDataException("Geef een geldige naam en geldige productnamen op.");
        products = products.Select(product => product.Trim()).ToArray();
        if (products.Distinct(StringComparer.OrdinalIgnoreCase).Count() != products.Length)
            throw new InvalidDataException("Een product mag maar één keer in een set voorkomen.");
        await gate.WaitAsync(cancellationToken);
        try
        {
            var sets = (await ReadCatalogAsync(cancellationToken)).ToList();
            var index = id is null ? -1 : sets.FindIndex(set => set.Id == id);
            if (id is not null && index < 0) throw new FileNotFoundException();
            if (sets.Any(set => set.Id != id && string.Equals(set.Name, name, StringComparison.OrdinalIgnoreCase)))
                throw new InvalidDataException("Deze naam is al in gebruik.");
            var result = new ProductSetResponse(id ?? Guid.NewGuid().ToString("N"), name, products);
            if (index < 0) sets.Add(result); else sets[index] = result;
            await WriteAsync(catalogPath, sets, cancellationToken);
            return result;
        }
        finally { gate.Release(); }
    }

    public async Task DeleteAsync(string id, CancellationToken cancellationToken)
    {
        await gate.WaitAsync(cancellationToken);
        try
        {
            var sets = (await ReadCatalogAsync(cancellationToken)).ToList();
            if (sets.RemoveAll(set => set.Id == id) == 0) throw new FileNotFoundException();
            await WriteAsync(catalogPath, sets, cancellationToken);
        }
        finally { gate.Release(); }
    }

    public async Task<ProductSetResponse?> ReadSnapshotAsync(string version, CancellationToken cancellationToken)
    {
        var directory = OutputPaths.VersionDirectory(outputDirectory, version);
        if (Directory.Exists(directory) && (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidDataException("De uitvoermap is een koppeling en kan niet veilig worden gebruikt.");
        var path = OutputPaths.FilePath(outputDirectory, version, "product-set.json");
        if (!File.Exists(path)) return null;
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidDataException("De productenset is een koppeling en kan niet veilig worden gebruikt.");
        return JsonSerializer.Deserialize<ProductSetResponse>(await File.ReadAllBytesAsync(path, cancellationToken), Options)
            ?? throw new InvalidDataException("De productenset van de planning is ongeldig.");
    }

    public async Task<ProductSetResponse> SelectAsync(string version, string? id, IEnumerable<string> existingProducts, CancellationToken cancellationToken)
    {
        await gate.WaitAsync(cancellationToken);
        try
        {
            if (await ReadSnapshotAsync(version, cancellationToken) is not null)
                throw new VersionAlreadyExistsException();
            var selected = (await ReadCatalogAsync(cancellationToken)).SingleOrDefault(set => set.Id == id)
                ?? throw new InvalidDataException("Kies een bestaande productenset.");
            var products = selected.Products.Concat(existingProducts.Where(product => !string.IsNullOrWhiteSpace(product))
                    .Select(product => product.Trim()))
                .Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            var snapshot = selected with { Products = products };
            await WriteAsync(OutputPaths.FilePath(outputDirectory, version, "product-set.json"), snapshot, cancellationToken);
            return snapshot;
        }
        finally { gate.Release(); }
    }

    private async Task<ProductSetResponse[]> ReadCatalogAsync(CancellationToken cancellationToken)
    {
        if (!File.Exists(catalogPath)) return [];
        return JsonSerializer.Deserialize<ProductSetResponse[]>(await File.ReadAllBytesAsync(catalogPath, cancellationToken), Options)
            ?? throw new InvalidDataException("De productensets zijn ongeldig.");
    }

    private static async Task WriteAsync<T>(string path, T value, CancellationToken cancellationToken)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temporary = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            await File.WriteAllBytesAsync(temporary, JsonSerializer.SerializeToUtf8Bytes(value, Options), cancellationToken);
            File.Move(temporary, path, overwrite: true);
        }
        finally { if (File.Exists(temporary)) File.Delete(temporary); }
    }
}
