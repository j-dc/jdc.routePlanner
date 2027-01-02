import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import Papa from 'papaparse';
import { environment } from './environment';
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

interface DeliveryInput {
  csvRecordNumber?: number;
  name: string;
  street: string;
  houseNumber: string;
  postcode: string;
  municipality: string;
  product1: string;
  quantity1: number;
  product2: string;
  quantity2: number;
  product3: string;
  quantity3: number;
  product4: string;
  quantity4: number;
  products?: { product: string; quantity: number }[] | null;
}

interface ProductSet {
  id: string;
  name: string;
  products: string[];
}
interface DeliveryInputRecord {
  csvRecordNumber: number;
  delivery: DeliveryInput;
}

interface DeliveryListResponse {
  inputHash: string;
  deliveries: DeliveryInputRecord[];
}

type ReviewFilter = 'open' | 'all' | 'accepted' | 'unresolved';
type AddressColumn = 'straat' | 'huisnummer' | 'postcode' | 'plaats';

interface ProductColumnMapping {
  label: string;
  productColumn: string;
  quantityColumn: string;
  defaultProduct: string;
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, PhotonSearchComponent, RouteMapComponent, VersionSettingsComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
})
export class AppComponent implements OnInit, OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = environment.reviewApiUrl;

  readonly addressColumns: { key: AddressColumn; label: string }[] = [
    { key: 'straat', label: 'Straat' },
    { key: 'huisnummer', label: 'Huisnummer' },
    { key: 'postcode', label: 'Postcode' },
    { key: 'plaats', label: 'Plaats' },
  ];
  productColumns: ProductColumnMapping[] = [];
  productSets: ProductSet[] = [];
  selectedProductSetId = '';
  planningProductSet: ProductSet | null = null;
  needsProductSet = false;
  productSetLoading = false;
  productSetError = '';
  showProductSets = false;
  managingProductSets = false;
  editingProductSetId: string | null = null;
  productSetName = '';
  productSetLines = '';
  productSetSaving = false;
  productMappings: Record<string, string> = {};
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
  creatingPlanning = false;
  createPlanningError = '';
  step: 'review' | 'routes' = 'review';
  csvName = '';
  csvHeaders: string[] = [];
  csvRows: string[][] = [];
  columns: Record<AddressColumn, string> = { straat: '', huisnummer: '', postcode: '', plaats: '' };
  nameColumn = '';
  invalidProductRecords: number[] = [];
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
  deliveries: DeliveryInput[] = [];
  deliveryRecordNumbers: number[] = [];
  deliveryDraft: DeliveryInput | null = null;
  deliveryDraftIndex: number | null = null;
  confirmRemoveDelivery = false;
  checkDetailsOpen = true;
  deliveriesLoading = false;
  deliveriesSaving = false;
  deliveriesChanged = false;
  deliveriesError = '';
  deliveriesStale = false;
  inputHash = '';
  csvImportOpen = false;

  ngOnInit(): void {
    this.resetProductMappings();
    this.loadProductSets();
    this.http.get<string[]>(`${this.apiUrl}/api/versions`).subscribe({
      next: versions => {
        this.versions = versions;
        this.versionsLoading = false;
        if (versions.length) this.selectVersion(versions[0]);
      },
      error: error => {
        this.versionsLoading = false;
        this.versionError = this.errorText(error, 'De versies konden niet worden geladen.');
      },
    });
  }

  loadProductSets(): void {
    this.http.get<ProductSet[]>(`${this.apiUrl}/api/product-sets`).subscribe({
      next: sets => { this.productSets = sets; },
      error: error => { this.productSetError = this.errorText(error, 'Productensets konden niet worden geladen.'); },
    });
  }

  editProductSet(set?: ProductSet): void {
    this.editingProductSetId = set?.id ?? null;
    this.productSetName = set?.name ?? '';
    this.productSetLines = set?.products.join('\n') ?? '';
    this.productSetError = '';
    this.managingProductSets = true;
  }

  saveProductSet(): void {
    if (this.productSetSaving) return;
    this.productSetSaving = true;
    this.productSetError = '';
    const body = { name: this.productSetName, products: this.productSetLines.split(/\r?\n/).map(line => line.trim()).filter(Boolean) };
    const request = this.editingProductSetId
      ? this.http.put<ProductSet>(`${this.apiUrl}/api/product-sets/${encodeURIComponent(this.editingProductSetId)}`, body)
      : this.http.post<ProductSet>(`${this.apiUrl}/api/product-sets`, body);
    request.subscribe({
      next: set => {
        this.productSets = [...this.productSets.filter(existing => existing.id !== set.id), set];
        this.selectedProductSetId = set.id;
        this.productSetSaving = false;
        this.managingProductSets = false;
      },
      error: error => {
        this.productSetSaving = false;
        this.productSetError = this.errorText(error, 'De productenset kon niet worden opgeslagen.');
      },
    });
  }

  deleteProductSet(set: ProductSet): void {
    if (this.productSetSaving || !confirm(`Productenset "${set.name}" verwijderen? Bestaande planningen behouden hun kopie.`)) return;
    this.productSetSaving = true;
    this.http.request<void>('DELETE', `${this.apiUrl}/api/product-sets/${encodeURIComponent(set.id)}`, { body: {} }).subscribe({
      next: () => {
        this.productSets = this.productSets.filter(existing => existing.id !== set.id);
        if (this.selectedProductSetId === set.id) this.selectedProductSetId = '';
        this.productSetSaving = false;
      },
      error: error => {
        this.productSetSaving = false;
        this.productSetError = this.errorText(error, 'De productenset kon niet worden verwijderd.');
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
    if (this.planningProductSet && this.selectedVersion !== 'new' && this.step === 'review' && this.deliveries.length)
      this.loadCheckStatus(this.selectedVersion, true);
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
    this.planningProductSet = null;
    this.needsProductSet = false;
    this.productSetError = '';
    this.versionName = '';
    this.createPlanningError = '';
    this.fileSelection++;
    this.csvName = '';
    this.csvHeaders = [];
    this.csvRows = [];
    this.columns = { straat: '', huisnummer: '', postcode: '', plaats: '' };
    this.nameColumn = '';
    this.resetProductMappings();
    this.invalidProductRecords = [];
    this.inputError = '';
    this.clearInputMessage();
    this.errorMessage = '';
    this.clearSavedMessage();
    this.document = null;
    this.deliveries = [];
    this.deliveryRecordNumbers = [];
    this.deliveryDraft = null;
    this.deliveryDraftIndex = null;
    this.confirmRemoveDelivery = false;
    this.checkDetailsOpen = true;
    this.deliveriesLoading = false;
    this.deliveriesSaving = false;
    this.inputHash = '';
    this.deliveriesChanged = false;
    this.deliveriesError = '';
    this.deliveriesStale = false;
    this.csvImportOpen = false;
    this.activeRecordNumber = null;
    this.manualSearchResults.clear();
    this.checkRunning = false;
    this.checkPhase = null;
    this.checkProgress = null;
    this.checkBusy = false;
    this.checkStarting = false;
    this.checkMissing = false;
    this.checkAvailable = false;
    this.checkStatusError = '';
    this.autoCheckAttempted = false;
    this.retryAutoCheckAfterBusy = false;
    if (version === 'new') {
      this.step = 'review';
    } else {
      this.step = 'review';
      this.loading = true;
      this.productSetLoading = true;
      this.http.get<ProductSet | null>(`${this.apiUrl}/api/versions/${encodeURIComponent(version)}/product-set`).subscribe({
        next: snapshot => {
          if (version !== this.selectedVersion) return;
          this.productSetLoading = false;
          this.planningProductSet = snapshot;
          this.needsProductSet = !snapshot;
          this.loadDeliveries(version, !!snapshot);
          if (!snapshot) this.loading = false;
        },
        error: error => {
          if (version !== this.selectedVersion) return;
          this.productSetLoading = false;
          this.loading = false;
          this.productSetError = this.errorText(error, 'De productenset van de planning kon niet worden geladen.');
        },
      });
    }
  }

  selectPlanningProductSet(): void {
    if (!this.selectedProductSetId || !this.inputHash || this.productSetSaving) return;
    const version = this.selectedVersion;
    this.productSetSaving = true;
    this.productSetError = '';
    this.http.put<ProductSet>(`${this.apiUrl}/api/versions/${encodeURIComponent(version)}/product-set`, {
      productSetId: this.selectedProductSetId, inputHash: this.inputHash,
    }).subscribe({
      next: snapshot => {
        this.productSetSaving = false;
        if (version !== this.selectedVersion) return;
        this.planningProductSet = snapshot;
        this.needsProductSet = false;
        if (this.deliveries.length) { this.loading = true; this.loadCheckStatus(version, true); }
      },
      error: error => {
        this.productSetSaving = false;
        this.productSetError = this.errorText(error, 'De productenset kon niet worden gekozen.');
      },
    });
  }
  private loadDeliveries(version: string, initializeReview = false): void {
    this.deliveriesLoading = true;
    this.deliveriesError = '';
    this.http.get<DeliveryListResponse>(`${this.apiUrl}/api/versions/${encodeURIComponent(version)}/deliveries`).subscribe({
      next: response => {
        if (version !== this.selectedVersion) return;
        this.inputHash = response.inputHash;
        this.deliveries = response.deliveries.map(record => ({ ...record.delivery, csvRecordNumber: record.csvRecordNumber }));
        this.deliveryRecordNumbers = response.deliveries.map(record => record.csvRecordNumber);
        this.deliveriesChanged = false;
        this.deliveriesStale = false;
        this.deliveriesLoading = false;
        if (initializeReview) {
          if (this.deliveries.length) this.loadCheckStatus(version, true);
          else this.loading = false;
        }
      },
      error: error => {
        if (version !== this.selectedVersion) return;
        this.deliveriesLoading = false;
        this.deliveriesError = this.errorText(error, 'De leveringen konden niet worden geladen.');
        if (initializeReview) this.loadCheckStatus(version, true);
      },
    });
  }

  reloadDeliveries(): void {
    this.cancelDeliveryEdit();
    this.loadDeliveries(this.selectedVersion);
  }

  addDelivery(): void {
    this.deliveryDraft = {
      name: '',
      street: '',
      houseNumber: '',
      postcode: '',
      municipality: '',
      product1: '',
      quantity1: 1,
      product2: '',
      quantity2: 0,
      product3: '',
      quantity3: 0,
      product4: '',
      quantity4: 0,
      products: (this.planningProductSet?.products ?? []).map(product => ({ product, quantity: 0 })),
    };
    this.deliveryDraftIndex = null;
    this.confirmRemoveDelivery = false;
  }

  get activeDelivery(): DeliveryInput | null {
    const index = this.deliveryRecordNumbers.indexOf(this.activeRecordNumber ?? -1);
    return index < 0 ? null : this.deliveries[index];
  }

  editDelivery(): void {
    const index = this.deliveryRecordNumbers.indexOf(this.activeRecordNumber ?? -1);
    if (index < 0) return;
    const delivery = this.deliveries[index];
    const products = this.deliveryProducts(delivery);
    this.deliveryDraft = { ...delivery, products: (this.planningProductSet?.products ?? []).map(product => ({
      product, quantity: products.filter(item => item.product.trim().toLowerCase() === product.toLowerCase())
        .reduce((sum, item) => sum + item.quantity, 0),
    })) };
    this.deliveryDraftIndex = index;
    this.confirmRemoveDelivery = false;
  }

  cancelDeliveryEdit(): void {
    this.deliveryDraft = null;
    this.deliveryDraftIndex = null;
    this.confirmRemoveDelivery = false;
  }

  saveDeliveryEdit(): void {
    if (!this.deliveryDraft || this.deliveriesSaving) return;
    const products = (this.deliveryDraft.products ?? []).filter(product => product.quantity !== 0);
    this.deliveryDraft.products = products.length ? products : [{ product: '', quantity: 1 }];
    const updated = [...this.deliveries];
    if (this.deliveryDraftIndex === null) {
      updated.push({ ...this.deliveryDraft });
    } else {
      updated[this.deliveryDraftIndex] = { ...this.deliveryDraft };
    }
    this.saveDeliveries(updated);
  }

  removeDelivery(): void {
    const index = this.deliveryRecordNumbers.indexOf(this.activeRecordNumber ?? -1);
    if (index < 0 || this.deliveries.length <= 1) return;
    const updated = this.deliveries.filter((_, deliveryIndex) => deliveryIndex !== index);
    this.confirmRemoveDelivery = false;
    this.saveDeliveries(updated);
  }

  saveDeliveries(updated: DeliveryInput[] = this.deliveries): void {
    if ((!this.deliveriesChanged && updated === this.deliveries) || this.deliveriesSaving || !updated.length) return;
    if (!this.inputHash) return;
    const version = this.selectedVersion;
    this.deliveriesSaving = true;
    this.deliveriesError = '';
    const compatibleDeliveries = updated.map(delivery => {
      if (!delivery.products) return delivery;
      const products = [...delivery.products];
      while (products.length < 4) products.push({ product: '', quantity: 0 });
      return {
        ...delivery,
        product1: products[0].product, quantity1: products[0].quantity,
        product2: products[1].product, quantity2: products[1].quantity,
        product3: products[2].product, quantity3: products[2].quantity,
        product4: products[3].product, quantity4: products[3].quantity,
      };
    });
    this.http.put<DeliveryListResponse>(`${this.apiUrl}/api/versions/${encodeURIComponent(version)}/deliveries`, {
      inputHash: this.inputHash,
      deliveries: compatibleDeliveries,
    }).subscribe({
      next: response => {
        if (version !== this.selectedVersion) return;
        this.inputHash = response.inputHash;
        this.deliveries = response.deliveries.map(record => ({ ...record.delivery, csvRecordNumber: record.csvRecordNumber }));
        this.deliveryRecordNumbers = response.deliveries.map(record => record.csvRecordNumber);
        this.cancelDeliveryEdit();
        this.deliveriesChanged = false;
        this.deliveriesStale = false;
        this.deliveriesSaving = false;
        this.document = null;
        this.routeAvailable = false;
        this.routeSetupComplete = false;
        this.cancelGeometryPreparation();
        this.checkMissing = true;
        this.checkAvailable = true;
        this.checkRunning = false;
        this.checkBusy = false;
        this.checkStatusError = '';
        this.startAddressCheck();
      },
      error: error => {
        if (version !== this.selectedVersion) return;
        this.deliveriesSaving = false;
        this.deliveriesError = this.errorText(error, 'De leveringen konden niet worden opgeslagen.');
        this.deliveriesStale = error instanceof HttpErrorResponse && error.status === 409 &&
          this.deliveriesError.includes('intussen gewijzigd');
      },
    });
  }

  createPlanning(): void {
    if (this.versionNameError || !this.selectedProductSetId || this.versionsLoading || this.creatingPlanning) return;
    this.creatingPlanning = true;
    this.createPlanningError = '';
    this.http.post<{ id: string }>(`${this.apiUrl}/api/versions/create-empty`, { name: this.versionName, productSetId: this.selectedProductSetId }).subscribe({
      next: response => {
        this.creatingPlanning = false;
        this.versions = [response.id, ...this.versions.filter(version => version !== response.id)];
        this.selectVersion(response.id);
        this.inputMessage = 'Routeplanning aangemaakt.';
        this.inputMessageTimer = setTimeout(() => this.clearInputMessage(), 4000);
      },
      error: error => {
        this.creatingPlanning = false;
        this.createPlanningError = this.errorText(error, 'De planning kon niet worden opgeslagen.');
      },
    });
  }

  importCsvIntoPlanning(): void {
    if (!this.mappingValid || !this.csvRows.length || this.deliveriesSaving || this.unknownProductsUnmapped) return;
    const missingIndex = this.missingAddressIndex();
    if (missingIndex >= 0) {
      this.inputError = `CSV-record ${missingIndex + 2} mist een verplicht adresveld.`;
      return;
    }
    if (this.invalidProductRecords.length) {
      this.inputError = `CSV-record ${this.invalidProductRecords[0]} heeft ongeldige productgegevens. Controleer de productnamen en aantallen.`;
      return;
    }
    const added = this.csvRows.map(row => this.mapDelivery(row));
    this.deliveries.push(...added);
    this.deliveriesChanged = true;
    this.inputError = '';
    this.csvImportOpen = false;
    this.resetCsvImport();
  }

  private resetCsvImport(): void {
    this.fileSelection++;
    this.csvName = '';
    this.csvHeaders = [];
    this.csvRows = [];
    this.columns = { straat: '', huisnummer: '', postcode: '', plaats: '' };
    this.nameColumn = '';
    this.resetProductMappings();
    this.invalidProductRecords = [];
    this.inputError = '';
  }

  showStep(step: 'review' | 'routes'): void {
    if (step === 'review' && this.selectedVersion === 'new') return;
    if (step === 'review' && this.loading) return;
    if (step === 'routes' && (!this.document?.readyForNextStep || this.loading || this.saving || this.searching ||
        this.deliveriesChanged || this.deliveriesSaving || this.deliveryDraft)) return;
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

  async selectCsv(event: Event): Promise<void> {
    const selection = ++this.fileSelection;
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    this.csvName = '';
    this.csvHeaders = [];
    this.csvRows = [];
    this.columns = { straat: '', huisnummer: '', postcode: '', plaats: '' };
    this.nameColumn = '';
    this.resetProductMappings();
    this.invalidProductRecords = [];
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
      const malformedIndex = rows.findIndex(row => row.length !== headers.length);
      if (malformedIndex >= 0) throw new Error(`CSV-record ${malformedIndex + 2} heeft een onjuist aantal kolommen.`);
      this.csvName = file.name;
      this.csvHeaders = headers;
      this.csvRows = rows;
      const aliases: Record<AddressColumn, string[]> = {
        straat: ['straat', 'street'],
        huisnummer: ['huisnummer', 'nr.', 'huisnr', 'housenumber'],
        postcode: ['postcode', 'postal code'],
        plaats: ['plaats', 'gemeente', 'municipality', 'city'],
      };
      for (const column of this.addressColumns) {
        const index = this.findCsvColumnIndex(headers, aliases[column.key]);
        if (index >= 0) this.columns[column.key] = String(index);
      }
      this.nameColumn = this.findCsvColumn(headers, ['naam', 'name']);
      const maxProductIndex = headers.reduce((maximum, header) => {
        const match = /^(?:product|aantal)([1-9][0-9]*)$/i.exec(header.trim());
        return match ? Math.max(maximum, Number(match[1])) : maximum;
      }, 4);
      if (maxProductIndex > headers.length)
        throw new Error('De productkolommen zijn ongeldig genummerd.');
      while (this.productColumns.length < maxProductIndex) this.addProductMapping();
      this.productColumns.forEach((mapping, index) => {
        const productName = `product${index + 1}`;
        const quantityName = `aantal${index + 1}`;
        const productColumn = this.findCsvColumnIndex(headers, [productName]);
        const quantityColumn = this.findCsvColumnIndex(headers, [quantityName]);
        mapping.productColumn = productColumn < 0 ? '' : String(productColumn);
        mapping.quantityColumn = quantityColumn < 0 ? '' : String(quantityColumn);
      });
      if (!this.productColumns[0].quantityColumn) {
        const oldCountColumn = this.findCsvColumnIndex(headers, ['aantal']);
        if (oldCountColumn >= 0) {
          this.productColumns[0].quantityColumn = String(oldCountColumn);
          this.productColumns[0].defaultProduct = 'Pakket';
        }
      }
      this.refreshInvalidProductRecords();
    } catch (error) {
      if (selection === this.fileSelection) {
        this.inputError = error instanceof Error && error.name !== 'TypeError'
          ? error.message : 'Het bestand kon niet als UTF-8 worden gelezen.';
      }
    }

  }

  private findCsvColumnIndex(headers: string[], names: string[]): number {
    const accepted = new Set(names.map(name => name.toLowerCase()));
    return headers.findIndex(header => accepted.has(header.trim().toLowerCase()));
  }

  private findCsvColumn(headers: string[], names: string[]): string {
    const index = this.findCsvColumnIndex(headers, names);
    return index < 0 ? '' : String(index);
  }

  get mappingValid(): boolean {
    const values = [
      ...this.addressColumns.map(column => this.columns[column.key]),
      this.nameColumn,
      ...this.productColumns.flatMap(mapping => [mapping.productColumn, mapping.quantityColumn]),
    ].filter(value => value !== '');
    return this.addressColumns.every(column => this.columns[column.key] !== '') &&
      new Set(values).size === values.length;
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

  setProductColumn(index: number, field: 'productColumn' | 'quantityColumn', value: string): void {
    this.productColumns[index][field] = value;
    if (field === 'productColumn') this.productColumns[index].defaultProduct = '';
    this.refreshInvalidProductRecords();
  }

  private resetProductMappings(): void {
    this.productColumns = [];
    this.productMappings = {};
    for (let index = 0; index < 4; index++) this.addProductMapping();
  }

  addProductMapping(): void {
    this.productColumns.push({ label: `Product ${this.productColumns.length + 1}`, productColumn: '', quantityColumn: '', defaultProduct: '' });
  }

  deliveryProducts(delivery: DeliveryInput): { product: string; quantity: number }[] {
    return delivery.products ?? [
      { product: delivery.product1, quantity: delivery.quantity1 },
      { product: delivery.product2, quantity: delivery.quantity2 },
      { product: delivery.product3, quantity: delivery.quantity3 },
      { product: delivery.product4, quantity: delivery.quantity4 },
    ];
  }

  get unknownProducts(): string[] {
    const known = new Set((this.planningProductSet?.products ?? []).map(product => product.toLowerCase()));
    return [...new Set(this.csvRows.flatMap(row => this.productColumns.map(mapping => this.rawProduct(row, mapping)))
      .filter(product => product && !known.has(product.toLowerCase())))];
  }

  get unknownProductsUnmapped(): boolean {
    return this.unknownProducts.some(product => !this.productMappings[product]);
  }

  private refreshInvalidProductRecords(): void {
    this.invalidProductRecords = this.csvRows
      .map((row, index) => this.validProducts(row) ? 0 : index + 2)
      .filter(record => record !== 0);
  }

  private validProducts(row: string[]): boolean {
    let total = 0;
    let hasProduct = false;
    let namedTotal = 0;
    for (const [index, mapping] of this.productColumns.entries()) {
      const rawQuantity = mapping.quantityColumn === '' ? '' : row[Number(mapping.quantityColumn)]?.trim() ?? '';
      const product = mapping.productColumn === ''
        ? (rawQuantity ? mapping.defaultProduct : '')
        : row[Number(mapping.productColumn)]?.trim() ?? '';
      if (rawQuantity !== '' && !/^[0-9]+$/.test(rawQuantity)) return false;
      const quantity = rawQuantity === '' ? 0 : Number(rawQuantity);
      if (!Number.isSafeInteger(quantity) || quantity > 2147483647) return false;
      if (quantity > 0 && !product && !(index === 0 && quantity === 1)) return false;
      if (product.length > 300 || /[\u0000-\u001f\u007f]/.test(product)) return false;
      hasProduct ||= !!product;
      total += quantity;
      if (product) namedTotal += quantity;
    }
    return hasProduct ? namedTotal > 0 : total <= 1;
  }

  private mappedProduct(row: string[], mapping: ProductColumnMapping): { product: string; quantity: number } {
    const rawQuantity = mapping.quantityColumn === '' ? '' : row[Number(mapping.quantityColumn)]?.trim() ?? '';
    const rawProduct = this.rawProduct(row, mapping);
    const product = (this.planningProductSet?.products ?? []).find(value => value.toLowerCase() === rawProduct.toLowerCase())
      ?? this.productMappings[rawProduct] ?? rawProduct;
    return { product, quantity: rawQuantity === '' ? 0 : Number(rawQuantity) };
  }

  private rawProduct(row: string[], mapping: ProductColumnMapping): string {
    const rawQuantity = mapping.quantityColumn === '' ? '' : row[Number(mapping.quantityColumn)]?.trim() ?? '';
    return mapping.productColumn === ''
      ? (rawQuantity ? mapping.defaultProduct : '')
      : row[Number(mapping.productColumn)]?.trim() ?? '';
  }

  private mapDelivery(row: string[]): DeliveryInput {
    const value = (column: string): string => column === '' ? '' : row[Number(column)] ?? '';
    const products = this.productColumns.map(mapping => this.mappedProduct(row, mapping));
    if (products.every(item => !item.product && item.quantity === 0)) {
      products[0].quantity = 1;
    }
    return {
      name: value(this.nameColumn),
      street: value(this.columns.straat),
      houseNumber: value(this.columns.huisnummer),
      postcode: value(this.columns.postcode),
      municipality: value(this.columns.plaats),
      product1: products[0].product, quantity1: products[0].quantity,
      product2: products[1].product, quantity2: products[1].quantity,
      product3: products[2].product, quantity3: products[2].quantity,
      product4: products[3].product, quantity4: products[3].quantity,
      products,
    };
  }

  private missingAddressIndex(): number {
    return this.csvRows.findIndex(row => this.addressColumns.some(column => !row[Number(this.columns[column.key])]?.trim()));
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
        if (error instanceof HttpErrorResponse && (error.status === 404 ||
            (error.status === 409 && error.error?.detail ===
              'The input CSV changed. Run the address checker again before reviewing addresses.'))) {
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
    this.confirmRemoveDelivery = false;
    this.checkDetailsOpen = true;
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
    if (!this.activeRecord || this.saving || this.searching || this.deliveriesChanged || this.deliveriesSaving) {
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
    if (!this.activeRecord || this.searching || this.saving || this.deliveriesChanged || this.deliveriesSaving) {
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