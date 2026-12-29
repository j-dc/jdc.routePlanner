import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import Papa from 'papaparse';
import { environment } from './environment';
import { ManualEntryComponent, ManualInputState, emptyManualInput } from './manual-entry.component';
import { PhotonSearchComponent } from './photon-search.component';
import { MapLocation, RouteMapComponent } from './route-map.component';
import { VersionSettingsComponent } from './version-settings.component';

interface ReviewAddress {
  street: string;
  houseNumber: string;
  postcode: string;
  municipality: string;
}

interface GeocodingCandidate {
  candidateId: string;
  name: string;
  street: string;
  houseNumber: string;
  postcode: string;
  municipality: string;
  countryCode: string;
  matchedFields: string[];
  matchedFieldCount: number;
  discoveryMethod: string;
  houseNumberMatchMode: string;
  isStrongAddressMatch: boolean;
  municipalityMatchState: string;
  geometryIsValid: boolean;
  longitude: number | null;
  latitude: number | null;
}

interface ReviewRecord {
  csvRecordNumber: number;
  address: ReviewAddress;
  geocodingStatus: string;
  geocodingReason: string;
  candidates: GeocodingCandidate[];
  decision: string;
  selectedCandidateId: string | null;
  latitude: number | null;
  longitude: number | null;
  notes: string;
  reviewedAtUtc: string | null;
}

interface ReviewDocument {
  totalRecords: number;
  pendingCount: number;
  acceptedCount: number;
  unresolvedCount: number;
  readyForNextStep: boolean;
  records: ReviewRecord[];
}

interface PhotonSearchResponse {
  review: ReviewDocument;
  resultsReturned: number;
  newCandidatesAdded: number;
  candidateIds: string[];
}

interface AddressCheckStatus {
  state: string;
  phase?: string | null;
  completed?: number | null;
  total?: number | null;
}

interface PlanningSummary {
  id: string;
  deliveries: number;
  hasReview: boolean;
  accepted: number | null;
  pending: number | null;
  unresolved: number | null;
}

interface PlanningOverview {
  id: string;
  summary: PlanningSummary | null;
  error: string;
}

type ReviewFilter = 'open' | 'all' | 'accepted' | 'unresolved';
type AddressColumn = 'straat' | 'nr.' | 'postcode' | 'gemeente';
type ExtraColumn = 'rit' | 'naam' | 'bellen' | 'Opmerking' | 'opmerking' | 'klas';
type InputPhase = 'name' | 'file' | 'address' | 'extras';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, ManualEntryComponent, PhotonSearchComponent, RouteMapComponent, VersionSettingsComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
})
export class AppComponent implements OnInit, OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = environment.reviewApiUrl;

  readonly addressColumns: { key: AddressColumn; label: string }[] = [
    { key: 'straat', label: 'Straat' },
    { key: 'nr.', label: 'Huisnummer' },
    { key: 'postcode', label: 'Postcode' },
    { key: 'gemeente', label: 'Gemeente' },
  ];
  private readonly outputHeaders: (AddressColumn | ExtraColumn | 'aantal')[] =
    ['rit', 'naam', 'straat', 'nr.', 'postcode', 'gemeente', 'aantal', 'bellen', 'Opmerking', 'opmerking', 'klas'];
  private fileSelection = 0;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private geometryTimer: ReturnType<typeof setTimeout> | null = null;
  private geometryGeneration = 0;
  private geometryChecking = false;
  private geometryStarted = false;
  private inputMessageTimer: ReturnType<typeof setTimeout> | null = null;
  private savedMessageTimer: ReturnType<typeof setTimeout> | null = null;
  private autoCheckAttempted = false;
  private retryAutoCheckAfterBusy = false;
  private readonly manualSearchResults = new Map<number, string[]>();
  versions: string[] = [];
  selectedVersion = 'new';
  versionName = '';
  versionsLoading = true;
  versionError = '';
  step: 'input' | 'review' | 'routes' = 'input';
  inputPhase: InputPhase = 'name';
  inputMethod: 'csv' | 'manual' = 'csv';
  manualInput: ManualInputState = emptyManualInput();
  csvName = '';
  csvHeaders: string[] = [];
  csvRows: string[][] = [];
  columns: Record<AddressColumn, string> = { straat: '', 'nr.': '', postcode: '', gemeente: '' };
  commentColumn = '';
  packageCountColumn = '';
  invalidPackageCountRecords: number[] = [];
  defaultInvalidPackageCounts = false;
  uploading = false;
  inputError = '';
  inputMessage = '';

  private reviewDocument: ReviewDocument | null = null;
  mapLocations: MapLocation[] = [];
  routeAvailable = false;
  routeSetupComplete = false;

  get document(): ReviewDocument | null { return this.reviewDocument; }
  set document(document: ReviewDocument | null) {
    this.reviewDocument = document;
    this.mapLocations = (document?.records ?? [])
      .filter(record => (record.decision === 'accepted' || record.decision === 'auto_accepted') &&
        record.latitude !== null && record.longitude !== null &&
        Number.isFinite(record.latitude) && Number.isFinite(record.longitude) &&
        Math.abs(record.latitude) <= 85.05112878 && Math.abs(record.longitude) <= 180)
      .map(record => ({
        recordNumber: record.csvRecordNumber,
        address: this.addressText(record.address),
        candidateId: record.selectedCandidateId?.toUpperCase() ?? null,
        latitude: record.latitude!,
        longitude: record.longitude!,
      }));
  }

  get missingMapLocations(): number {
    return (this.document?.totalRecords ?? 0) - this.mapLocations.length;
  }
  activeRecordNumber: number | null = null;
  manualSearchQuery = '';
  notes = '';
  filter: ReviewFilter = 'open';
  loading = false;
  saving = false;
  searching = false;
  errorMessage = '';
  savedMessage = '';
  checkRunning = false;
  checkPhase: string | null = null;
  checkProgress: { completed: number; total: number } | null = null;
  checkBusy = false;
  checkStarting = false;
  checkMissing = false;
  checkAvailable = false;
  checkStatusError = '';
  geometryPreparing = false;
  geometryError = '';
  managingPlans = false;
  planningOverviews: PlanningOverview[] = [];
  planningError = '';
  deletingVersion: string | null = null;
  confirmDeleteVersion: string | null = null;
  private managementGeneration = 0;

  ngOnInit(): void {
    this.http.get<string[]>(`${this.apiUrl}/api/versions`).subscribe({
      next: versions => { this.versions = versions; this.versionsLoading = false; },
      error: error => {
        this.versionsLoading = false;
        this.versionError = this.errorText(error, 'De versies konden niet worden geladen.');
      },
    });
  }

  ngOnDestroy(): void {
    this.managementGeneration++;
    this.clearStatusTimer();
    this.cancelGeometryPreparation();
    this.clearInputMessage();
    this.clearSavedMessage();
  }

  openPlanningManagement(): void {
    this.managingPlans = true;
    this.clearStatusTimer();
    this.cancelGeometryPreparation();
    this.planningError = '';
    this.confirmDeleteVersion = null;
    const generation = ++this.managementGeneration;
    this.planningOverviews = this.versions.map(id => ({ id, summary: null, error: '' }));
    for (const overview of this.planningOverviews) {
      this.http.get<PlanningSummary>(`${this.apiUrl}/api/versions/${encodeURIComponent(overview.id)}/summary`).subscribe({
        next: summary => { if (generation === this.managementGeneration) overview.summary = summary; },
        error: error => {
          if (generation === this.managementGeneration)
            overview.error = this.errorText(error, 'Het overzicht kon niet worden geladen.');
        },
      });
    }
  }

  closePlanningManagement(): void {
    this.managementGeneration++;
    this.managingPlans = false;
    this.confirmDeleteVersion = null;
    if (this.selectedVersion !== 'new' && this.step === 'review') this.loadCheckStatus(this.selectedVersion, true);
    else if (this.document?.readyForNextStep) this.ensureGeometry();
  }

  openManagedPlanning(version: string): void {
    this.managementGeneration++;
    this.managingPlans = false;
    this.selectVersion(version);
  }

  deletePlanning(version: string): void {
    if (this.deletingVersion || this.confirmDeleteVersion !== version) return;
    this.deletingVersion = version;
    this.planningError = '';
    this.http.request<void>('DELETE', `${this.apiUrl}/api/versions/${encodeURIComponent(version)}`, { body: {} }).subscribe({
      next: () => {
        this.deletingVersion = null;
        this.confirmDeleteVersion = null;
        this.versions = this.versions.filter(id => id !== version);
        this.planningOverviews = this.planningOverviews.filter(item => item.id !== version);
        if (this.selectedVersion === version) this.selectVersion('new');
      },
      error: error => {
        this.deletingVersion = null;
        this.planningError = this.errorText(error, 'De planning kon niet worden verwijderd.');
      },
    });
  }

  versionLabel(version: string): string {
    if (version === 'legacy') return 'Bestaande invoer';
    if (!/^[0-9]{8}T[0-9]{13}Z$/.test(version)) return version;
    const iso = `${version.slice(0, 4)}-${version.slice(4, 6)}-${version.slice(6, 8)}T${version.slice(9, 11)}:${version.slice(11, 13)}:${version.slice(13, 15)}.${version.slice(15, 18)}Z`;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return version;
    return `${date.toLocaleString('nl-BE', { dateStyle: 'short', timeStyle: 'medium' })}.${version.slice(15, 22)}`;
  }

  selectVersion(version: string): void {
    this.clearStatusTimer();
    this.cancelGeometryPreparation();
    this.routeAvailable = false;
    this.routeSetupComplete = false;
    this.selectedVersion = version;
    this.versionName = '';
    this.inputPhase = 'name';
    this.inputMethod = 'csv';
    this.manualInput = emptyManualInput();
    this.fileSelection++;
    this.csvName = '';
    this.csvHeaders = [];
    this.csvRows = [];
    this.columns = { straat: '', 'nr.': '', postcode: '', gemeente: '' };
    this.commentColumn = '';
    this.packageCountColumn = '';
    this.invalidPackageCountRecords = [];
    this.defaultInvalidPackageCounts = false;
    this.inputError = '';
    this.clearInputMessage();
    this.errorMessage = '';
    this.clearSavedMessage();
    this.document = null;
    this.activeRecordNumber = null;
    this.manualSearchResults.clear();
    this.checkRunning = false;
    this.checkPhase = null;
    this.checkProgress = null;
    this.checkBusy = false;
    this.checkMissing = false;
    this.checkAvailable = false;
    this.checkStatusError = '';
    this.autoCheckAttempted = false;
    this.retryAutoCheckAfterBusy = false;
    if (version === 'new') {
      this.step = 'input';
    } else {
      this.showStep('review');
    }
  }

  showStep(step: 'input' | 'review' | 'routes'): void {
    if (step === 'review' && this.selectedVersion === 'new') return;
    if (step === 'review' && this.loading) return;
    if (step === 'routes' && (!this.document?.readyForNextStep || this.loading || this.saving || this.searching)) return;
    if (step !== 'routes') {
      this.routeAvailable = false;
      this.routeSetupComplete = false;
    }
    this.step = step;
    if (step === 'review') {
      this.loadCheckStatus(this.selectedVersion, true);
    }
  }

  startAddressCheck(): void {
    if (!this.checkMissing || !this.checkAvailable || this.checkStarting || this.checkRunning || this.checkBusy) return;
    const version = this.selectedVersion;
    this.checkStarting = true;
    this.errorMessage = '';
    this.http.post<{ state: string }>(`${this.apiUrl}/api/versions/${encodeURIComponent(version)}/address-check`, {}).subscribe({
      next: () => {
        this.checkStarting = false;
        if (version !== this.selectedVersion) return;
        this.checkMissing = false;
        this.checkRunning = true;
        this.checkPhase = null;
        this.checkProgress = null;
        this.retryAutoCheckAfterBusy = false;
        this.scheduleStatus(version);
      },
      error: error => {
        this.checkStarting = false;
        if (version !== this.selectedVersion) return;
        this.errorMessage = this.errorText(error, 'De adrescontrole kon niet worden gestart.');
        if (error instanceof HttpErrorResponse && error.status === 409) {
          this.retryAutoCheckAfterBusy = true;
          this.loadCheckStatus(version, false);
        }
      },
    });
  }

  private startMissingAddressCheck(): void {
    if (this.step !== 'review' || this.autoCheckAttempted || !this.checkMissing || !this.checkAvailable ||
        this.checkStarting || this.checkRunning || this.checkBusy) return;
    this.autoCheckAttempted = true;
    this.startAddressCheck();
  }

  private loadCheckStatus(version: string, initial: boolean): void {
    this.clearStatusTimer();
    if (initial) this.loading = true;
    this.http.get<AddressCheckStatus>(`${this.apiUrl}/api/versions/${encodeURIComponent(version)}/address-check`).subscribe({
      next: status => {
        if (version !== this.selectedVersion) return;
        this.loading = false;
        this.checkAvailable = true;
        this.checkStatusError = '';
        if (status.state === 'running') {
          this.checkRunning = true;
          this.checkPhase = status.phase ?? null;
          this.checkProgress = null;
          if (status.phase === 'geocoding' && (status.completed != null || status.total != null)) {
            if (typeof status.completed === 'number' && typeof status.total === 'number' &&
                Number.isSafeInteger(status.completed) && Number.isSafeInteger(status.total) &&
                status.completed >= 0 && status.total >= status.completed) {
              this.checkProgress = { completed: status.completed, total: status.total };
            } else {
              this.checkStatusError = 'De voortgang van de adrescontrole is ongeldig.';
            }
          }
          this.checkBusy = false;
          this.checkMissing = false;
          this.document = null;
          this.errorMessage = '';
          this.scheduleStatus(version);
        } else if (status.state === 'busy') {
          this.checkPhase = null;
          this.checkProgress = null;
          if (this.retryAutoCheckAfterBusy) {
            this.autoCheckAttempted = false;
            this.retryAutoCheckAfterBusy = false;
          }
          this.checkRunning = false;
          this.checkBusy = true;
          this.checkMissing = false;
          this.document = null;
          this.errorMessage = '';
          this.scheduleStatus(version);
        } else {
          this.checkPhase = null;
          this.checkProgress = null;
          this.checkRunning = false;
          this.checkBusy = false;
          if (status.state === 'failed') {
            this.autoCheckAttempted = true;
            this.retryAutoCheckAfterBusy = false;
            this.checkMissing = true;
            this.errorMessage = 'De automatische adrescontrole is mislukt. Probeer opnieuw.';
            this.scheduleStatus(version);
          } else if (status.state === 'idle' && this.checkMissing && !initial) {
            this.startMissingAddressCheck();
            if (!this.checkStarting) this.scheduleStatus(version);
          } else {
            this.loadReview();
          }
        }
      },
      error: error => {
        if (version !== this.selectedVersion) return;
        this.loading = false;
        this.checkPhase = null;
        this.checkProgress = null;
        this.checkAvailable = false;
        this.checkStatusError = this.errorText(error, 'De status van de adrescontrole is niet beschikbaar.');
        if (this.checkRunning || this.checkBusy || this.checkMissing) this.scheduleStatus(version);
        else this.loadReview();
      },
    });
  }

  private scheduleStatus(version: string): void {
    this.clearStatusTimer();
    this.statusTimer = setTimeout(() => this.loadCheckStatus(version, false), 2000);
  }

  private clearStatusTimer(): void {
    if (this.statusTimer !== null) clearTimeout(this.statusTimer);
    this.statusTimer = null;
  }

  private cancelGeometryPreparation(): void {
    this.geometryGeneration++;
    if (this.geometryTimer !== null) clearTimeout(this.geometryTimer);
    this.geometryTimer = null;
    this.geometryChecking = false;
    this.geometryStarted = false;
    this.geometryPreparing = false;
    this.geometryError = '';
  }

  retryGeometryPreparation(): void {
    this.cancelGeometryPreparation();
    this.ensureGeometry();
  }

  private ensureGeometry(): void {
    if (!this.document?.readyForNextStep || this.geometryChecking || this.selectedVersion === 'new') return;
    if (this.geometryTimer !== null) clearTimeout(this.geometryTimer);
    this.geometryTimer = null;
    const version = this.selectedVersion;
    const generation = this.geometryGeneration;
    const current = () => generation === this.geometryGeneration && version === this.selectedVersion && !!this.document?.readyForNextStep;
    const url = `${this.apiUrl}/api/versions/${encodeURIComponent(version)}/osm-geometry`;
    const fail = (error: unknown) => {
      if (!current()) return;
      this.geometryChecking = false;
      this.geometryPreparing = false;
      this.geometryError = this.errorText(error, 'De lokale geometrie kon niet worden verwerkt.');
    };
    const retry = () => {
      if (!current()) return;
      this.geometryChecking = false;
      this.geometryTimer = setTimeout(() => this.ensureGeometry(), 2000);
    };
    this.geometryChecking = true;
    this.geometryPreparing = true;
    this.geometryError = '';
    this.http.get<object>(url).subscribe({
      next: () => {
        if (!current()) return;
        this.geometryChecking = false;
        this.geometryPreparing = false;
      },
      error: error => {
        if (!current()) return;
        if (!(error instanceof HttpErrorResponse) || ![404, 409].includes(error.status)) {
          fail(error);
          return;
        }
        this.http.get<{ state: string }>(`${url}/status`).subscribe({
          next: status => {
            if (!current()) return;
            if (status.state === 'running' || status.state === 'busy') {
              retry();
            } else if (status.state === 'failed' && this.geometryStarted) {
              fail('De lokale geometrie kon niet worden verwerkt.');
            } else {
              this.http.post(url, {}).subscribe({
                next: () => { if (current()) { this.geometryStarted = true; retry(); } },
                error: startError => {
                  if (startError instanceof HttpErrorResponse && startError.status === 409 &&
                      startError.error?.detail === 'Er loopt al een adrescontrole of geometrie-extractie.') retry();
                  else fail(startError);
                },
              });
            }
          },
          error: fail,
        });
      },
    });
  }

  private clearInputMessage(): void {
    if (this.inputMessageTimer !== null) clearTimeout(this.inputMessageTimer);
    this.inputMessageTimer = null;
    this.inputMessage = '';
  }

  private clearSavedMessage(): void {
    if (this.savedMessageTimer !== null) clearTimeout(this.savedMessageTimer);
    this.savedMessageTimer = null;
    this.savedMessage = '';
  }

  nextInputPhase(): void {
    if (this.uploading) return;
    this.inputError = '';
    if (this.inputPhase === 'name' && !this.versionNameError && !this.versionsLoading) {
      this.inputPhase = 'file';
    } else if (this.inputPhase === 'file' && this.csvRows.length) {
      this.inputPhase = 'address';
    } else if (this.inputPhase === 'address' && this.mappingValid) {
      const missingIndex = this.missingAddressIndex();
      if (missingIndex >= 0) {
        this.inputError = `CSV-record ${missingIndex + 2} mist een verplicht adresveld.`;
        return;
      }
      this.inputPhase = 'extras';
    }
  }

  previousInputPhase(): void {
    if (this.uploading) return;
    this.inputError = '';
    if (this.inputPhase === 'file') {
      this.fileSelection++;
      this.inputPhase = 'name';
    } else if (this.inputPhase === 'address') {
      this.inputPhase = 'file';
    } else if (this.inputPhase === 'extras') {
      this.inputPhase = 'address';
    }
  }

  async selectCsv(event: Event): Promise<void> {
    const selection = ++this.fileSelection;
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    this.csvName = '';
    this.csvHeaders = [];
    this.csvRows = [];
    this.columns = { straat: '', 'nr.': '', postcode: '', gemeente: '' };
    this.commentColumn = '';
    this.packageCountColumn = '';
    this.invalidPackageCountRecords = [];
    this.defaultInvalidPackageCounts = false;
    this.inputError = '';
    this.clearInputMessage();
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      this.inputError = 'Het CSV-bestand mag maximaal 10 MB groot zijn.';
      return;
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (selection !== this.fileSelection) return;
      const parsed = Papa.parse<string[]>(text.replace(/^\uFEFF/, ''), { skipEmptyLines: false });
      const rows = parsed.data;
      if (rows.length > 1 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
      if (parsed.errors.length) throw new Error('Het CSV-bestand is ongeldig of het scheidingsteken kon niet worden bepaald.');
      const headers = rows.shift();
      if (!headers || headers.length < 4 || !rows.length) throw new Error('Het CSV-bestand moet een kopregel en minstens één levering bevatten.');
      const repeatedHeader = this.outputHeaders.find(header =>
        !this.addressColumns.some(column => column.key === header) &&
        headers.filter(source => source.trim() === header).length > 1);
      if (repeatedHeader) throw new Error(`De kolom ${repeatedHeader} komt meer dan eens voor.`);
      const malformedIndex = rows.findIndex(row => row.length !== headers.length);
      if (malformedIndex >= 0) throw new Error(`CSV-record ${malformedIndex + 2} heeft een onjuist aantal kolommen.`);
      this.csvName = file.name;
      this.csvHeaders = headers;
      this.csvRows = rows;
      for (const column of this.addressColumns) {
        const index = headers.findIndex(header => header.trim().toLowerCase() === column.key);
        if (index >= 0) this.columns[column.key] = String(index);
      }
      const commentIndex = headers.findIndex(header => header.trim() === 'Opmerking');
      this.commentColumn = commentIndex < 0 ? '' : String(commentIndex);
      const packageCountIndex = headers.findIndex(header => header.trim() === 'aantal');
      this.setPackageCountColumn(packageCountIndex < 0 ? '' : String(packageCountIndex));
      this.inputPhase = 'address';
    } catch (error) {
      if (selection === this.fileSelection) {
        this.inputError = error instanceof Error && error.name !== 'TypeError'
          ? error.message : 'Het bestand kon niet als UTF-8 worden gelezen.';
      }
    }
  }

  get mappingValid(): boolean {
    const values = this.addressColumns.map(column => this.columns[column.key]);
    return values.every(value => value !== '') && new Set(values).size === values.length;
  }

  get versionNameError(): string {
    if (this.versionName !== this.versionName.trim() ||
        !/^[A-Za-z0-9](?:[A-Za-z0-9 _-]{0,62}[A-Za-z0-9])?$/.test(this.versionName) ||
        /^(?:new|legacy|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(this.versionName))
      return 'Gebruik 1 tot 64 letters zonder accenten, cijfers, spaties, koppeltekens of underscores. Begin en eindig met een letter of cijfer; gereserveerde namen zijn niet toegestaan.';
    if (this.versions.some(version => version.toLowerCase() === this.versionName.toLowerCase()))
      return 'Deze versienaam bestaat al. Kies een andere naam.';
    return '';
  }

  setPackageCountColumn(column: string): void {
    this.packageCountColumn = column;
    this.invalidPackageCountRecords = this.csvRows
      .map((row, index) => this.validPackageCount(column === '' ? '' : row[Number(column)]) ? 0 : index + 2)
      .filter(record => record !== 0);
  }

  private validPackageCount(value: string): boolean {
    const trimmed = value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
    const count = Number(trimmed);
    return /^[0-9]+$/.test(trimmed) && count >= 1 && count <= 2147483647;
  }

  private missingAddressIndex(): number {
    return this.csvRows.findIndex(row => this.addressColumns.some(column => !row[Number(this.columns[column.key])].trim()));
  }

  uploadCsv(): void {
    if (this.versionNameError || !this.mappingValid || !this.csvRows.length || this.uploading ||
        (this.invalidPackageCountRecords.length > 0 && !this.defaultInvalidPackageCounts)) return;
    const missingIndex = this.missingAddressIndex();
    if (missingIndex >= 0) {
      this.inputError = `CSV-record ${missingIndex + 2} mist een verplicht adresveld.`;
      return;
    }
    const indices = this.outputHeaders.map(header => {
      if (header === 'straat' || header === 'nr.' || header === 'postcode' || header === 'gemeente') {
        return Number(this.columns[header]);
      }
      if (header === 'aantal') return this.packageCountColumn === '' ? -1 : Number(this.packageCountColumn);
      if (header === 'Opmerking') return this.commentColumn === '' ? -1 : Number(this.commentColumn);
      return this.csvHeaders.findIndex(source => source.trim() === header);
    });
    const csv = Papa.unparse({ fields: this.outputHeaders, data: this.csvRows.map(row => indices.map((index, outputIndex) => {
      const value = index < 0 ? '' : row[index];
      return this.outputHeaders[outputIndex] === 'aantal' && this.defaultInvalidPackageCounts && !this.validPackageCount(value) ? '1' : value;
    })) },
      { delimiter: ';', newline: '\r\n' });
    this.uploading = true;
    this.inputError = '';
    this.clearInputMessage();
    this.http.post<{ id: string }>(`${this.apiUrl}/api/versions?name=${encodeURIComponent(this.versionName)}`, csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } }).subscribe({
      next: response => this.finishInput(response.id, this.csvRows.length),
      error: error => {
        this.uploading = false;
        this.inputError = this.errorText(error, 'Het invoerbestand kon niet worden opgeslagen.');
      },
    });
  }

  setInputMethod(method: 'csv' | 'manual'): void {
    if (this.uploading) return;
    this.inputMethod = method;
    this.inputError = '';
  }

  get canSaveManual(): boolean {
    return !this.versionNameError && !this.uploading && this.manualInput.entries.length > 0 && !this.manualInput.searching;
  }

  saveManual(): void {
    if (!this.canSaveManual) return;
    const addresses = this.manualInput.entries.map(entry => ({
      name: entry.name,
      street: entry.location.street,
      houseNumber: entry.location.houseNumber,
      postcode: entry.location.postcode,
      municipality: entry.location.municipality,
      packageCount: entry.packageCount,
      comment: entry.comment,
      location: entry.location,
    }));
    this.uploading = true;
    this.inputError = '';
    this.clearInputMessage();
    this.http.post<{ id: string }>(`${this.apiUrl}/api/manual-versions`, { name: this.versionName, addresses }).subscribe({
      next: response => this.finishInput(response.id, addresses.length),
      error: error => {
        this.uploading = false;
        this.inputError = this.errorText(error, 'De adressen konden niet worden opgeslagen.');
      },
    });
  }

  private finishInput(id: string, count: number): void {
    this.uploading = false;
    this.document = null;
    this.activeRecordNumber = null;
    this.versions = [id, ...this.versions.filter(version => version !== id)];
    this.selectedVersion = id;
    this.autoCheckAttempted = false;
    this.retryAutoCheckAfterBusy = false;
    this.inputMessage = `${count} ${count === 1 ? 'levering' : 'leveringen'} opgeslagen.`;
    this.inputMessageTimer = setTimeout(() => this.clearInputMessage(), 4000);
    this.showStep('review');
  }

  get activeRecord(): ReviewRecord | null {
    return this.document?.records.find(record => record.csvRecordNumber === this.activeRecordNumber) ?? null;
  }

  get visibleRecords(): ReviewRecord[] {
    const records = this.document?.records ?? [];
    if (this.filter === 'open') {
      return records.filter(record => record.decision === 'pending' || record.decision === 'unresolved');
    }
    if (this.filter === 'accepted') {
      return records.filter(record => record.decision === 'accepted' || record.decision === 'auto_accepted');
    }
    if (this.filter === 'unresolved') {
      return records.filter(record => record.decision === 'unresolved');
    }
    return records;
  }

  loadReview(): void {
    const version = this.selectedVersion;
    this.loading = true;
    this.errorMessage = '';
    this.checkMissing = false;
    this.http.get<ReviewDocument>(`${this.apiUrl}/api/versions/${encodeURIComponent(version)}/review`).subscribe({
      next: document => {
        if (version !== this.selectedVersion) return;
        this.document = document;
        this.loading = false;
        this.ensureGeometry();
        const firstOpen = this.visibleRecords.find(record => record.decision === 'pending' || record.decision === 'unresolved');
        this.selectRecord(firstOpen ?? this.visibleRecords[0] ?? null);
      },
      error: error => {
        if (version !== this.selectedVersion) return;
        this.loading = false;
        if (error instanceof HttpErrorResponse && error.status === 404) {
          this.checkMissing = true;
          this.startMissingAddressCheck();
          if (!this.checkStarting) this.scheduleStatus(version);
        } else {
          this.errorMessage = this.errorText(error, 'Het reviewrapport kon niet worden geladen.');
        }
      },
    });
  }

  selectRecord(record: ReviewRecord | null): void {
    this.activeRecordNumber = record?.csvRecordNumber ?? null;
    this.manualSearchQuery = record ? [
      [record.address.street, record.address.houseNumber].filter(Boolean).join(' '),
      [record.address.postcode, record.address.municipality].filter(Boolean).join(' '),
    ].filter(Boolean).join(', ') : '';
    this.notes = record?.notes ?? '';
    this.clearSavedMessage();
  }

  get manualSearchActive(): boolean {
    return !!this.activeRecord && (this.manualSearchResults.has(this.activeRecord.csvRecordNumber) ||
      this.activeRecord.candidates.some(candidate => candidate.discoveryMethod === 'manual_search'));
  }

  get displayedCandidates(): GeocodingCandidate[] {
    const record = this.activeRecord;
    if (!record) return [];
    const resultIds = this.manualSearchResults.get(record.csvRecordNumber) ?? [];
    const ranks = new Map(resultIds.map((id, index) => [id.toUpperCase(), index]));
    const rank = (candidate: GeocodingCandidate): number =>
      ranks.get(candidate.candidateId.toUpperCase()) ??
      (candidate.discoveryMethod === 'manual_search' ? resultIds.length : resultIds.length + 1);
    return [...record.candidates].sort((a, b) => rank(a) - rank(b));
  }

  isManualSearchResult(candidate: GeocodingCandidate): boolean {
    const ids = this.manualSearchResults.get(this.activeRecordNumber ?? -1) ?? [];
    return candidate.discoveryMethod === 'manual_search' ||
      ids.some(id => id.toUpperCase() === candidate.candidateId.toUpperCase());
  }

  setFilter(filter: ReviewFilter): void {
    this.filter = filter;
    if (!this.visibleRecords.some(record => record.csvRecordNumber === this.activeRecordNumber)) {
      this.selectRecord(this.visibleRecords[0] ?? null);
    }
  }

  saveDecision(decision: 'accepted' | 'unresolved', candidateId?: string): void {
    if (!this.activeRecord || this.saving || this.searching) {
      return;
    }
    if (decision === 'accepted' && !this.activeRecord.candidates.some(candidate =>
      candidate.candidateId === candidateId && candidate.geometryIsValid)) {
      this.errorMessage = 'Kies een kandidaat met geldige coördinaten.';
      return;
    }
    if (decision === 'unresolved' && !this.notes.trim()) {
      this.errorMessage = 'Geef een korte reden op voordat je het adres onopgelost markeert.';
      return;
    }

    this.saving = true;
    this.errorMessage = '';
    this.clearSavedMessage();
    const currentRecordNumber = this.activeRecord.csvRecordNumber;
    this.http.put<ReviewDocument>(`${this.apiUrl}/api/versions/${encodeURIComponent(this.selectedVersion)}/review/${currentRecordNumber}`, {
      decision,
      candidateId: decision === 'accepted' ? candidateId : null,
      notes: this.notes,
    }).subscribe({
      next: document => {
        this.document = document;
        this.saving = false;
        if (document.readyForNextStep) this.ensureGeometry();
        else this.cancelGeometryPreparation();
        const nextOpen = this.visibleRecords.find(record =>
          (record.decision === 'pending' || record.decision === 'unresolved') &&
          record.csvRecordNumber !== currentRecordNumber);
        const updatedRecord = this.visibleRecords.find(record => record.csvRecordNumber === currentRecordNumber);
        this.selectRecord(nextOpen ?? updatedRecord ?? this.visibleRecords[0] ?? null);
        this.savedMessage = decision === 'accepted' ? 'Locatie bevestigd en opgeslagen.' : 'Onopgelost gemarkeerd en opgeslagen.';
        this.savedMessageTimer = setTimeout(() => this.clearSavedMessage(), 4000);
      },
      error: error => {
        this.saving = false;
        this.errorMessage = this.errorText(error, 'De beslissing kon niet worden opgeslagen.');
      },
    });
  }

  searchPhoton(): void {
    if (!this.activeRecord || this.searching || this.saving) {
      return;
    }

    const query = this.manualSearchQuery.trim();
    if (query.length < 3) {
      this.errorMessage = 'Voer minimaal 3 tekens in om lokaal in Photon te zoeken.';
      return;
    }

    this.searching = true;
    this.manualSearchResults.set(this.activeRecord.csvRecordNumber, []);
    this.errorMessage = '';
    this.clearSavedMessage();
    const csvRecordNumber = this.activeRecord.csvRecordNumber;
    this.http.post<PhotonSearchResponse>(`${this.apiUrl}/api/versions/${encodeURIComponent(this.selectedVersion)}/review/${csvRecordNumber}/search`, { query }).subscribe({
      next: response => {
        this.document = response.review;
        this.manualSearchResults.set(csvRecordNumber, response.candidateIds);
        this.searching = false;
        const added = response.newCandidatesAdded;
        this.savedMessage = added > 0
          ? `Photon vond ${response.resultsReturned} resultaten; ${added} nieuwe kandidaten toegevoegd.`
          : `Photon vond ${response.resultsReturned} resultaten; er waren geen nieuwe kandidaten.`;
      },
      error: error => {
        this.searching = false;
        this.errorMessage = this.errorText(error, 'Zoeken in de lokale Photon-database is mislukt.');
      },
    });
  }

  addressText(address: ReviewAddress): string {
    return [address.street, address.houseNumber, address.postcode, address.municipality]
      .filter(Boolean)
      .join(', ');
  }

  candidateLocation(candidate: GeocodingCandidate): string {
    return [candidate.postcode, candidate.municipality, candidate.countryCode]
      .filter(Boolean)
      .join(' · ') || 'Geen adresdetails';
  }

  openStreetMapUrl(candidate: GeocodingCandidate): string | null {
    const objectMatch = /^(?<type>[NWR])\/(?<id>\d+)$/i.exec(candidate.candidateId);
    if (objectMatch?.groups) {
      const objectType = objectMatch.groups['type'].toUpperCase();
      const objectPath = objectType === 'N' ? 'node' : objectType === 'W' ? 'way' : 'relation';
      return `https://www.openstreetmap.org/${objectPath}/${objectMatch.groups['id']}`;
    }

    if (candidate.latitude === null || candidate.longitude === null ||
        !Number.isFinite(candidate.latitude) || !Number.isFinite(candidate.longitude) ||
        candidate.latitude < -90 || candidate.latitude > 90 ||
        candidate.longitude < -180 || candidate.longitude > 180) {
      return null;
    }

    return `https://www.openstreetmap.org/?mlat=${candidate.latitude}&mlon=${candidate.longitude}#map=18/${candidate.latitude}/${candidate.longitude}`;
  }

  recordLabel(record: ReviewRecord): string {
    if (record.decision === 'unresolved') {
      return 'Onopgelost';
    }
    if (record.decision === 'accepted') {
      return 'Beoordeeld';
    }
    if (record.decision === 'auto_accepted') {
      return 'Automatisch geldig';
    }
    return record.geocodingStatus === 'needs_review' ? 'Controle nodig' : 'Nog te beoordelen';
  }

  private errorText(error: unknown, fallback: string): string {
    if (error instanceof HttpErrorResponse) {
      let payload = error.error;
      if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch { payload = null; }
      }
      const message = payload?.detail ?? payload?.title;
      return typeof message === 'string' ? message : `${fallback} (HTTP ${error.status || 'onbekend'})`;
    }
    return fallback;
  }
}