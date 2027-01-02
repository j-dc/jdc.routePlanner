# Driver PDF worker

This isolated component uses Ubuntu 24.04, Python 3, ReportLab and DejaVu Sans.
Build from the repository root:

```powershell
docker build -f containers\driver-pdf\Dockerfile -t driver-pdf:local .
```

Run the image on an isolated application network with a private writable output
mount at `/output`, writable by UID/GID 1654. No OSM source, input or review
mount is needed; the output mount also supplies the rendered route maps. The service runs as UID/GID 1654, listens on port 8084 and
should not be exposed publicly. Restrict its network access to the trusted
routeplanner API. Configure `DRIVER_PDF_API_URL` (default
`http://routeplanner-api:8080`) and `DRIVER_PDF_OUTPUT_DIR` (default `/output`).

`GET /health`, `GET /status/{version}` and `POST /start` with JSON
`{"version":"legacy"}` are the service interface. The reserved `legacy` version,
existing timestamp versions, and safe named versions are accepted. Named versions
use 1–64 ASCII letters, digits, spaces, hyphens or underscores; they start and end
with a letter or digit and exclude reserved system names. A start returns 202 or 409 if
another job is active. Status `state` is `idle`, `running`, `busy`,
`completed` or `failed`, with an optional `message` and, on completion,
`outputDirectory` relative to the output root. A restart reports interrupted
running jobs as failed when their status is requested. The current PDFs are
published directly in `<output root>/<version>/driver-pdf/`; a successful run
replaces that version's previous PDF directory. Status is stored as
`<output root>/<version>/driver-pdf-status.json`. A failed job removes only
its own staging directory and leaves the previously published PDFs intact.

The API must provide `driver-pdf-data` and
`route-calculation` under `/api/versions/{version}/`. The first is a stable,
byte-identical JSON snapshot while all relevant inputs and route calculation
remain unchanged.
Route calculation must report `{"state":"completed"}` only when current.
The worker checks both again before publishing; the snapshot must change when
any relevant data changes, including route recalculation.

The service logs its progress and failure phase to the container log, including
per-driver PDF completion.
The log contains no delivery names, addresses, or coordinates.

The importable `renderer.render(snapshot, output_dir, maps)` requires an
existing empty private staging directory and a dictionary mapping each driver
number to its PNG bytes. Snapshot fields are the camelCase
contract: `version`, `routes`, `locations`, `deliveries`.
The first location is the depot (`csvRecordNumber: null`);
each other location and delivery must occur exactly once in the trips, indexed
by `matrixIndex`. Delivery text fields are strings, and each delivery contains
one or more product/quantity pairs. Quantities are non-negative integers; a positive
quantity requires a product name, except for the first pair with a blank name
and quantity one, which represents an address without a product. This default
is not included in the product total or displayed as a product.
Each route stop has a `deliveryCount` of one: product quantities do not
affect route capacity. The worker reads
`<output root>/<version>/route-maps/manifest.json` and each driver's PNG,
verifying their hashes against the current snapshot before generating PDFs.
Render the maps again after upgrading or changing the plan: missing, outdated
or invalid maps cause a failed status and leave earlier PDFs unchanged.
No geocoder, map or route-geometry request is made during PDF generation. PDF
files are written atomically, and failures raise exceptions.
Each delivery has separate Google Maps and Apple Maps directions buttons.
Their HTTPS links are intended to open the corresponding app on mobile devices
that support universal links, or the map service in a browser. Opening a link
contacts the selected third-party navigation service, which may receive the
destination coordinates.
Each PDF starts with the driver's total product quantity, address count, estimated
distance and estimated duration, then the driver's map with OpenStreetMap
attribution and route links, followed by deliveries in stop order. Distance
is rounded to 0.1 km; duration includes driving, service and reload time and is
rounded up to whole minutes.
At the top, sequential Google Maps route links cover the complete driver's
itinerary, including the depot between trips and after the last trip. Each link
ends where the next begins and has at most three intermediate waypoints, the
documented limit for mobile browsers. The route is split across these links to
stay within mobile waypoint limits and keep each URL short.
Google Maps may show a route preview
instead of starting navigation, and some products do not support waypoints.
Google Maps chooses its own roads; these links do not reproduce the Valhalla
route geometry. Opening a link sends its included coordinates to Google.
The PDF reader and device decide whether a link opens in a new window, browser
tab or maps app; the PDF cannot enforce this.

To run focused tests with synthetic data (the working tree must be writable
for short-lived test fixtures), after building the image:

```powershell
docker run --rm --entrypoint python3 -v "${PWD}:/work" -w /work driver-pdf:local tests/DriverPdf.Tests.py
```

The tests use synthetic data to check PDF content, stop order, links, input
validation and worker lifecycle.
