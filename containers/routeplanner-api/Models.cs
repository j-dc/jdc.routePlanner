namespace RoutePlanner.Api;

/// <summary>Current state of the automatic address check.</summary>
public sealed record AddressCheckStatus(string State, string? Phase = null, string? RunId = null, int? Completed = null, int? Total = null);

public sealed record AddressCheckProgress(string? RunId, int? Completed, int? Total);

/// <summary>Overview of a saved route planning and its address review.</summary>
public sealed record PlanningSummaryResponse(
    string Id, int Deliveries, bool HasReview, int? Accepted, int? Pending, int? Unresolved);

/// <summary>Name of a new, initially empty route planning.</summary>
public sealed record CreatePlanningRequest(string? Name, string? ProductSetId);

/// <summary>Identifier of the newly created route planning.</summary>
public sealed record CreatePlanningResponse(string Id);

/// <summary>Producten in een herbruikbare set.</summary>
public sealed record ProductSetResponse(string Id, string Name, string[] Products);

/// <summary>Naam en producten van een productenset.</summary>
public sealed record SaveProductSetRequest(string? Name, string[]? Products);

/// <summary>Keuze van een productenset voor een bestaande planning.</summary>
public sealed record SelectProductSetRequest(string? ProductSetId, string? InputHash);

public sealed record DeliveryInputRequest
{
    public int? CsvRecordNumber { get; init; }
    public string Name { get; init; } = string.Empty;
    public string Street { get; init; } = string.Empty;
    public string HouseNumber { get; init; } = string.Empty;
    public string Postcode { get; init; } = string.Empty;
    public string Municipality { get; init; } = string.Empty;
    public string Product1 { get; init; } = string.Empty;
    public int Quantity1 { get; init; }
    public string Product2 { get; init; } = string.Empty;
    public int Quantity2 { get; init; }
    public string Product3 { get; init; } = string.Empty;
    public int Quantity3 { get; init; }
    public string Product4 { get; init; } = string.Empty;
    public int Quantity4 { get; init; }
    public ProductQuantity[]? Products { get; init; }
}

public sealed record ProductQuantity(string Product, int Quantity);

public sealed record DeliveryCsvRow(
    int CsvRecordNumber, string Name, string Street, string HouseNumber, string Postcode,
    string Municipality, ProductQuantity[] Products);

public sealed record DeliveryInputRecord(int CsvRecordNumber, DeliveryInputRequest Delivery);

public sealed record DeliveryListResponse(string InputHash, List<DeliveryInputRecord> Deliveries);

public sealed record ReplaceDeliveriesRequest(string InputHash, List<DeliveryInputRequest> Deliveries);

/// <summary>Validated snapshot for a capacity-constrained route calculation.</summary>
public sealed record RouteCalculationInput(
    string Version, string MatrixSha256, string InputSha256, int DriverCount,
    int ServiceSeconds, int Capacity, int ReloadSeconds, int MaxDifferenceMinutes, int[] DeliveryCounts);

public sealed record AddressCheckReport
{
    public DateTimeOffset CreatedAtUtc { get; init; }
    public string? InputSha256 { get; init; }
    public int TotalRecords { get; init; }
    public string? PreviousReviewFingerprint { get; init; }
    public List<AddressCheckResult> Results { get; init; } = [];
}

public sealed record AddressCheckResult
{
    public int CsvRecordNumber { get; init; }
    public int? PreviousCsvRecordNumber { get; init; }
    public ReviewAddress? Address { get; init; }
    public string Status { get; init; } = string.Empty;
    public string Reason { get; init; } = string.Empty;
    public int CandidateCount { get; init; }
    public List<GeocodingCandidate> Candidates { get; init; } = [];
    public double? Latitude { get; init; }
    public double? Longitude { get; init; }
}

public sealed record ReviewAddress
{
    public string Street { get; init; } = string.Empty;
    public string HouseNumber { get; init; } = string.Empty;
    public string Postcode { get; init; } = string.Empty;
    public string Municipality { get; init; } = string.Empty;
}

public sealed record GeocodingCandidate
{
    public string CandidateId { get; init; } = string.Empty;
    public string Name { get; init; } = string.Empty;
    public string Street { get; init; } = string.Empty;
    public string HouseNumber { get; init; } = string.Empty;
    public string Postcode { get; init; } = string.Empty;
    public string Municipality { get; init; } = string.Empty;
    public string CountryCode { get; init; } = string.Empty;
    public string[] MatchedFields { get; init; } = [];
    public int MatchedFieldCount { get; init; }
    public string DiscoveryMethod { get; init; } = "geocoding";
    public string HouseNumberMatchMode { get; init; } = "exact";
    public bool IsExactAddressMatch { get; init; }
    public bool IsStrongAddressMatch { get; init; }
    public string MunicipalityMatchState { get; init; } = string.Empty;
    public bool GeometryIsValid { get; init; }
    public double? Longitude { get; init; }
    public double? Latitude { get; init; }
}

public sealed record ReviewDocument
{
    public int SchemaVersion { get; init; } = 2;
    public string SourceFingerprint { get; init; } = string.Empty;
    public DateTimeOffset SourceReportCreatedAtUtc { get; init; }
    public DateTimeOffset CreatedAtUtc { get; init; }
    public DateTimeOffset UpdatedAtUtc { get; init; }
    public int TotalRecords { get; init; }
    public List<ReviewRecord> Records { get; init; } = [];
    public int PendingCount => Records.Count(record => record.Decision == ReviewDecision.Pending);
    public int AcceptedCount => Records.Count(record => record.Decision is ReviewDecision.AutoAccepted or ReviewDecision.Accepted);
    public int UnresolvedCount => Records.Count(record => record.Decision == ReviewDecision.Unresolved);
    public bool ReadyForNextStep => TotalRecords > 0 && AcceptedCount == TotalRecords;
}

public sealed record ReviewRecord
{
    public int CsvRecordNumber { get; init; }
    public ReviewAddress Address { get; init; } = new();
    public string GeocodingStatus { get; init; } = string.Empty;
    public string GeocodingReason { get; init; } = string.Empty;
    public List<GeocodingCandidate> Candidates { get; init; } = [];
    public string Decision { get; init; } = ReviewDecision.Pending;
    public string? SelectedCandidateId { get; init; }
    public double? Latitude { get; init; }
    public double? Longitude { get; init; }
    public string Notes { get; init; } = string.Empty;
    public DateTimeOffset? ReviewedAtUtc { get; init; }
}

public sealed record ReviewDecisionRequest
{
    public string Decision { get; init; } = string.Empty;
    public string? CandidateId { get; init; }
    public string? Notes { get; init; }
}

public static class ReviewDecision
{
    public const string Pending = "pending";
    public const string AutoAccepted = "auto_accepted";
    public const string Accepted = "accepted";
    public const string Unresolved = "unresolved";
}

public sealed record PhotonSearchRequest
{
    public string Query { get; init; } = string.Empty;
}

public sealed record PhotonSearchResponse
{
    public ReviewDocument Review { get; init; } = new();
    public int ResultsReturned { get; init; }
    public int NewCandidatesAdded { get; init; }
    public List<string> CandidateIds { get; init; } = [];
}