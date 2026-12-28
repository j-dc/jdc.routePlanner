import { CommonModule } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { AfterViewInit, Component, ElementRef, Input, OnChanges, OnDestroy, SimpleChanges, ViewChild, inject } from '@angular/core';
import Feature from 'ol/Feature';
import Map from 'ol/Map';
import View from 'ol/View';
import { createEmpty, extend, isEmpty } from 'ol/extent';
import GeoJSON from 'ol/format/GeoJSON';
import Point from 'ol/geom/Point';
import TileLayer from 'ol/layer/Tile';
import VectorLayer from 'ol/layer/Vector';
import { fromLonLat } from 'ol/proj';
import Cluster from 'ol/source/Cluster';
import OSM from 'ol/source/OSM';
import VectorSource from 'ol/source/Vector';
import { Circle as CircleStyle, Fill, Icon, Stroke, Style, Text } from 'ol/style';
import { Subscription } from 'rxjs';
import { environment } from './environment';

const START_MARKER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="44" height="54" viewBox="0 0 44 54">
  <path d="M22 52C22 52 4 34 4 21a18 18 0 0 1 36 0c0 13-18 31-18 31z" fill="#b04d25" stroke="#ffffff" stroke-width="3" stroke-linejoin="round"/>
  <path d="M22 11 10.5 21.5h3.5V31h16v-9.5h3.5z" fill="#ffffff"/>
  <rect x="19" y="23.5" width="6" height="7.5" fill="#b04d25"/>
</svg>`;

const ROUTE_COLORS = [
  '#7EB26D', '#EAB839', '#6ED0E0', '#EF843C', '#E24D42', '#1F78C1', '#BA43A9', '#705DA0',
  '#508642', '#CCA300', '#447EBC', '#C15C17', '#890F02', '#0A437C', '#6D1F62', '#584477',
];

export interface MapLocation {
  recordNumber: number;
  address: string;
  candidateId: string | null;
  latitude: number;
  longitude: number;
}

@Component({
  selector: 'app-route-map',
  standalone: true,
  imports: [CommonModule],
  template: `
    <section class="map-workspace" aria-labelledby="map-title">
      <header class="map-heading">
        <div><p class="map-eyebrow">Routeplanning</p><h2 id="map-title">Leverlocaties</h2></div>
        <span class="location-count">{{ visibleLocations.length }} op kaart</span>
      </header>
      <p class="map-warning" *ngIf="missingCount" role="alert">{{ missingCount }} leveringen hebben geen bruikbare bevestigde coördinaten.</p>
      <p class="map-warning" *ngIf="routeError" role="alert">{{ routeError }} <button type="button" (click)="loadRoutes()">Opnieuw proberen</button></p>
      <p class="map-empty" *ngIf="routeLoading" role="status">Routes op de kaart laden…</p>
      <div class="geometry-notice" [class.missing-contours]="!geometryPreparing && !geometryRunning && !geometryBusy && !geometryError && missingContours" *ngIf="geometryPreparing || geometryError || missingContours || geometryRunning || geometryBusy" role="status">
        <span *ngIf="geometryPreparing || geometryRunning">Lokale geometrie wordt gerendered...</span>
        <span *ngIf="!geometryPreparing && !geometryRunning && geometryBusy">Er loopt al een andere verwerking.</span>
        <span *ngIf="!geometryPreparing && !geometryRunning && !geometryBusy && geometryError">{{ geometryError }}</span>
        <span *ngIf="!geometryPreparing && !geometryRunning && !geometryBusy && !geometryError && missingContours">Voor {{ missingContours }} leveringen is geen lokale contour beschikbaar.</span>
        <button *ngIf="!geometryPreparing && !geometryRunning && !geometryBusy" type="button" (click)="refreshGeometry()" [disabled]="geometryStarting">{{ geometryStarting ? 'Starten...' : 'Herbereken en laad de lokale geometrie' }}</button>
      </div>
      <div class="route-legend" *ngIf="routeLegend.length" role="group" aria-label="Routes op de kaart">
        <button type="button" [attr.aria-pressed]="selectedDriver === null" (click)="selectRoute(null)">Alle routes</button>
        <button type="button" *ngFor="let route of routeLegend" [attr.data-driver]="route.driver" [attr.aria-pressed]="selectedDriver === route.driver" (click)="selectRoute(route.driver)">
          <span class="route-swatch" [style.background-color]="route.color"></span>Chauffeur {{ route.driver }}
        </button>
      </div>
      <p class="map-empty" *ngIf="routeLegend.length > 16">Vanaf chauffeur 17 worden kleuren herhaald.</p>
      <div class="map-body">
        <div class="map-container">
          <div #mapTarget class="map" tabindex="0" aria-label="Kaart met bevestigde leverlocaties" [attr.data-render-state]="mapRenderState"
            [attr.data-geometry-state]="geometryPreparing || geometryLoading || geometryRunning || geometryBusy || geometryStarting ? 'loading' : geometryError ? 'error' : 'ready'"></div>
          <details class="map-options">
            <summary>Kaartopties</summary>
            <label><input #clusterOption type="checkbox" [checked]="clusteringEnabled" (change)="setClustering(clusterOption.checked)"> Leveradressen clusteren</label>
          </details>
        </div>
        <aside class="selection-panel" *ngIf="selectedLocations.length" aria-label="Geselecteerde leveringen">
          <div class="selection-heading"><h3>Leveringen</h3><span>{{ selectedLocations.length }}</span></div>
          <ul><li *ngFor="let location of selectedLocations"><strong>CSV-rij {{ location.recordNumber }}</strong><span>{{ location.address }}</span></li></ul>
        </aside>
      </div>
      <p class="map-empty" *ngIf="!locations.length">Geen bevestigde locaties beschikbaar.</p>
    </section>
  `,
  styles: [`
    :host { display: block; }
    .map-workspace { margin-top: 20px; }
    .map-heading, .selection-heading { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
    .map-heading { margin-bottom: 14px; }
    .map-heading h2, .selection-heading h3 { margin: 0; color: var(--ink); font-size: 19px; }
    .map-eyebrow { margin: 0 0 4px; color: var(--muted); font-size: 11px; font-weight: 750; text-transform: uppercase; }
    .location-count, .selection-heading span { color: var(--muted); font-size: 12px; font-weight: 700; }
    .map-body { display: grid; grid-template-columns: minmax(0, 1fr) auto; border: 1px solid var(--line); background: #dce5df; }
    .map-container { min-width: 0; position: relative; }
    .map { min-width: 0; height: clamp(400px, 60vh, 700px); }
    .map:focus-visible { outline: 3px solid #eaa35e; outline-offset: -3px; }
    .map-options { position: absolute; z-index: 1; top: 8px; right: 8px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 5px; background: var(--surface); color: var(--ink); font-size: 13px; }
    .map-options summary { cursor: pointer; font-weight: 700; }
    .map-options label { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
    .selection-panel { width: 270px; max-height: clamp(400px, 60vh, 700px); overflow: auto; padding: 18px; border-left: 1px solid var(--line); background: var(--surface); }
    .selection-heading h3 { font-size: 15px; }
    .selection-panel ul { margin: 12px 0 0; padding: 0; list-style: none; }
    .selection-panel li { display: grid; gap: 4px; padding: 11px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; font-size: 12px; }
    .selection-panel li strong { color: var(--muted); font-size: 11px; }
    .map-warning { padding: 10px 12px; color: var(--red); background: var(--red-pale); font-size: 13px; }
    .geometry-notice { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin: 0 0 14px; padding: 10px 12px; color: var(--red); background: var(--red-pale); font-size: 13px; }
    .geometry-notice.missing-contours { color: #173f55; background: #e3f2f8; }
    .geometry-notice button { min-height: 34px; padding: 6px 12px; border: 1px solid var(--forest); border-radius: 5px; background: var(--forest); color: white; font-weight: 700; }
    .geometry-notice button:disabled { cursor: not-allowed; opacity: 0.55; }
    .map-empty { color: var(--muted); font-size: 13px; }
    .route-legend { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 14px; }
    .route-legend button { display: inline-flex; align-items: center; gap: 6px; min-height: 34px; padding: 6px 10px; border: 1px solid var(--line); border-radius: 5px; background: var(--surface); color: var(--ink); cursor: pointer; font-size: 13px; }
    .route-legend button[aria-pressed="true"] { border-color: var(--forest); box-shadow: inset 0 0 0 1px var(--forest); font-weight: 700; }
    .route-legend button:focus-visible { outline: 3px solid #eaa35e; outline-offset: 2px; }
    .route-swatch { display: inline-block; width: 20px; height: 5px; }
    @media (max-width: 680px) {
      .map-body { grid-template-columns: 1fr; }
      .map { height: 430px; }
      .selection-panel { width: 100%; max-height: 220px; border-top: 1px solid var(--line); border-left: 0; }
    }
  `],
})
export class RouteMapComponent implements AfterViewInit, OnChanges, OnDestroy {
  private readonly http = inject(HttpClient);
  @Input() version = '';
  @Input() locations: MapLocation[] = [];
  @Input() missingCount = 0;
  @Input() routeAvailable = false;
  @Input() geometryPreparing = false;
  @ViewChild('mapTarget') private mapTarget!: ElementRef<HTMLElement>;

  selectedLocations: MapLocation[] = [];
  clusteringEnabled = false;
  geometryError = '';
  geometryLoading = true;
  geometryRunning = false;
  geometryBusy = false;
  geometryStarting = false;
  missingContours = 0;
  routeError = '';
  routeLoading = false;
  routeLegend: { driver: number; color: string }[] = [];
  selectedDriver: number | null = null;
  mapRenderState = 'loading';
  private readonly source = new VectorSource<Feature<Point>>();
  private readonly clusterSource = new Cluster({ distance: 36, source: this.source });
  private readonly markerLayer = new VectorLayer({ source: this.source });
  private readonly clusterLayer = new VectorLayer({ source: this.clusterSource, visible: false });
  private readonly geometrySource = new VectorSource();
  private readonly routeSource = new VectorSource();
  private readonly startSource = new VectorSource();
  private routeSubscription: Subscription | null = null;
  private routeDrivers = new globalThis.Map<number, number>();
  private geometrySubscription: Subscription | null = null;
  private statusSubscription: Subscription | null = null;
  private startSubscription: Subscription | null = null;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private geometryData: object | null = null;
  private map: Map | null = null;
  private renderGeneration = 0;

  ngAfterViewInit(): void {
    for (const layer of [this.markerLayer, this.clusterLayer]) {
      layer.setStyle(feature => {
        const locations = (feature.get('features') as Feature<Point>[] | undefined) ?? [feature];
        const count = locations.length;
        const hasMissingContour = locations.some(location => location.get('missingContour') === true);
        return new Style({
          image: new CircleStyle({
            radius: count > 1 ? 14 : 7,
            fill: new Fill({ color: count === 1 && this.routeDrivers.has(locations[0].get('location').recordNumber)
              ? this.routeColor(this.routeDrivers.get(locations[0].get('location').recordNumber)!)
              : hasMissingContour ? '#82b4cd' : '#1b5945' }),
            stroke: new Stroke({ color: '#ffffff', width: 2 }),
          }),
          text: count > 1 ? new Text({ text: String(count), fill: new Fill({ color: hasMissingContour ? '#173f55' : '#ffffff' }), font: '700 12px sans-serif' }) : undefined,
        });
      });
    }
    this.map = new Map({
      target: this.mapTarget.nativeElement,
      layers: [new TileLayer({ source: new OSM() }), new VectorLayer({
        source: this.geometrySource,
        style: new Style({
          fill: new Fill({ color: 'rgba(230, 129, 58, 0.3)' }),
          stroke: new Stroke({ color: '#b04d25', width: 3 }),
        }),
      }), new VectorLayer({
        source: this.routeSource,
        style: feature => this.selectedDriver === null || feature.get('driver') === this.selectedDriver
          ? new Style({ stroke: new Stroke({ color: this.routeColor(feature.get('driver') as number), width: 4 }) })
          : undefined,
      }), this.markerLayer, this.clusterLayer, new VectorLayer({
        source: this.startSource,
        zIndex: 10,
        style: new Style({
          image: new Icon({
            src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(START_MARKER_SVG)}`,
            anchor: [0.5, 1],
            width: 44,
            height: 54,
          }),
        }),
      })],
      view: new View({ center: fromLonLat([3.3, 50.9]), zoom: 10 }),
    });
    this.map.on('singleclick', event => {
      const features = this.map?.getFeaturesAtPixel(event.pixel, {
        layerFilter: layer => layer === this.markerLayer || layer === this.clusterLayer,
      }) ?? [];
      this.selectedLocations = features
        .flatMap(feature => (feature.get('features') as Feature<Point>[] | undefined) ?? [feature])
        .map(feature => feature.get('location') as MapLocation)
        .sort((first, second) => first.recordNumber - second.recordNumber);
    });
    this.updateLocations();
    this.loadGeometry();
    this.checkGeometryStatus(true);
    if (this.routeAvailable) this.loadRoutes();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (this.map) {
      if (changes['geometryPreparing'] && !this.geometryPreparing) {
        this.loadGeometry();
        this.checkGeometryStatus(true);
      }
      if (changes['locations']) {
        this.updateLocations();
        this.updateGeometry();
      }
      if (changes['routeAvailable'] || changes['version']) {
        this.clearRoutes();
        if (this.routeAvailable) this.loadRoutes();
      }
    }
  }

  ngOnDestroy(): void {
    this.routeSubscription?.unsubscribe();
    this.geometrySubscription?.unsubscribe();
    this.statusSubscription?.unsubscribe();
    this.startSubscription?.unsubscribe();
    if (this.statusTimer !== null) clearTimeout(this.statusTimer);
    this.map?.setTarget(undefined);
    this.map = null;
    this.clusterSource.setSource(null);
  }

  setClustering(enabled: boolean): void {
    this.clusteringEnabled = enabled;
    this.markerLayer.setVisible(!enabled);
    this.clusterLayer.setVisible(enabled);
    this.selectedLocations = [];
  }

  private routeColor(driver: number): string {
    return ROUTE_COLORS[(driver - 1) % ROUTE_COLORS.length];
  }

  private clearRoutes(): void {
    this.routeSubscription?.unsubscribe();
    const wasFiltered = this.selectedDriver !== null;
    this.selectedDriver = null;
    this.routeSource.clear();
    this.routeDrivers.clear();
    this.routeLegend = [];
    this.routeError = '';
    this.routeLoading = false;
    this.source.changed();
    this.clusterSource.changed();
    if (wasFiltered) {
      this.updateLocations();
      this.updateGeometry();
    }
  }

  selectRoute(driver: number | null): void {
    if (this.selectedDriver === driver) return;
    this.selectedDriver = driver;
    this.updateLocations();
    this.updateGeometry();
    this.routeSource.changed();
    this.waitForMapRender();
  }

  private waitForMapRender(): void {
    const generation = ++this.renderGeneration;
    this.mapRenderState = 'loading';
    this.map?.once('rendercomplete', () => {
      if (generation === this.renderGeneration) this.mapRenderState = 'ready';
    });
    this.map?.render();
  }

  loadRoutes(): void {
    this.clearRoutes();
    if (!this.routeAvailable) return;
    this.routeLoading = true;
    this.routeSubscription = this.http.get<object>(`${environment.reviewApiUrl}/api/versions/${encodeURIComponent(this.version)}/route-geometry`).subscribe({
      next: data => {
        try {
          const features = new GeoJSON().readFeatures(data, { featureProjection: 'EPSG:3857' });
          for (const feature of features) {
            const driver = feature.get('driver') as number;
            const records = feature.get('records') as unknown;
            if (!Number.isSafeInteger(driver) || driver < 1 || !Array.isArray(records) ||
                !records.every(record => Number.isSafeInteger(record)) || feature.getGeometry()?.getType() !== 'MultiLineString')
              throw new Error('Invalid route geometry');
            this.routeLegend.push({ driver, color: this.routeColor(driver) });
            for (const record of records) this.routeDrivers.set(record, driver);
          }
          this.routeSource.addFeatures(features);
          this.source.changed();
          this.clusterSource.changed();
        } catch {
          this.clearRoutes();
          this.routeError = 'De routegeometrie is ongeldig.';
        }
        this.routeLoading = false;
      },
      error: error => {
        this.routeLoading = false;
        const detail = error instanceof HttpErrorResponse ? error.error?.detail : null;
        this.routeError = typeof detail === 'string' ? detail : 'De routes konden niet op de kaart worden geladen.';
      },
    });
  }

  private updateLocations(): void {
    this.selectedLocations = [];
    this.source.clear();
    const locations = this.visibleLocations;
    this.source.addFeatures(locations.map(location => {
      const feature = new Feature(new Point(fromLonLat([location.longitude, location.latitude])));
      feature.set('location', location);
      return feature;
    }));
    const extent = createEmpty();
    if (locations.length) extend(extent, this.source.getExtent());
    if (this.selectedDriver !== null) {
      for (const feature of this.routeSource.getFeatures()) {
        if (feature.get('driver') === this.selectedDriver && feature.getGeometry())
          extend(extent, feature.getGeometry()!.getExtent());
      }
      if (this.startSource.getFeatures().length) extend(extent, this.startSource.getExtent());
    }
    if (!isEmpty(extent)) {
      this.map?.getView().fit(extent, { padding: [48, 48, 48, 48], maxZoom: 15 });
    }
  }

  get visibleLocations(): MapLocation[] {
    return this.selectedDriver === null ? this.locations
      : this.locations.filter(location => this.routeDrivers.get(location.recordNumber) === this.selectedDriver);
  }

  private loadGeometry(): void {
    this.geometrySubscription?.unsubscribe();
    this.geometryLoading = true;
    this.geometryError = '';
    this.geometryData = null;
    this.geometrySource.clear();
    this.startSource.clear();
    this.geometrySubscription = this.http.get<object>(`${environment.reviewApiUrl}/api/versions/${encodeURIComponent(this.version)}/osm-geometry`).subscribe({
      next: data => {
        this.geometryData = data;
        this.updateGeometry();
        this.geometryLoading = false;
      },
      error: error => {
        this.geometryLoading = false;
        this.geometryError = error instanceof HttpErrorResponse && error.status === 404
          ? 'Lokale OSM-geometrie ontbreekt voor deze versie.'
          : 'Lokale OSM-geometrie kon niet worden geladen.';
      },
    });
  }

  refreshGeometry(): void {
    if (this.geometryStarting || this.geometryRunning || this.geometryBusy) return;
    this.statusSubscription?.unsubscribe();
    if (this.statusTimer !== null) clearTimeout(this.statusTimer);
    this.geometryStarting = true;
    this.startSubscription = this.http.post<{ state: string }>(`${environment.reviewApiUrl}/api/versions/${encodeURIComponent(this.version)}/osm-geometry`, {}).subscribe({
      next: () => {
        this.geometryStarting = false;
        this.geometryRunning = true;
        this.scheduleGeometryStatus();
      },
      error: error => {
        this.geometryStarting = false;
        const detail = error instanceof HttpErrorResponse ? error.error?.detail : null;
        this.geometryError = typeof detail === 'string' ? detail : 'Lokale OSM-geometrie kon niet worden geladen.';
        if (error instanceof HttpErrorResponse && error.status === 409) this.checkGeometryStatus(false);
      },
    });
  }

  private checkGeometryStatus(initial: boolean): void {
    this.statusSubscription?.unsubscribe();
    this.statusSubscription = this.http.get<{ state: string }>(`${environment.reviewApiUrl}/api/versions/${encodeURIComponent(this.version)}/osm-geometry/status`).subscribe({
      next: status => {
        if (status.state === 'running') {
          this.geometryRunning = true;
          this.geometryBusy = false;
          this.scheduleGeometryStatus();
        } else if (status.state === 'busy') {
          this.geometryRunning = false;
          this.geometryBusy = true;
          this.scheduleGeometryStatus();
        } else {
          const wasRunning = this.geometryRunning;
          this.geometryRunning = false;
          this.geometryBusy = false;
          if (status.state === 'completed' && (wasRunning || (initial && this.geometryError))) this.loadGeometry();
          if (status.state === 'failed' && (wasRunning || this.geometryError)) this.geometryError = 'Lokale OSM-geometrie kon niet worden geladen.';
        }
      },
      error: () => {
        if (this.geometryRunning || this.geometryBusy) {
          this.geometryRunning = false;
          this.geometryBusy = false;
          this.geometryError = 'De status van de lokale geometrie is niet beschikbaar.';
        }
      },
    });
  }

  private scheduleGeometryStatus(): void {
    if (this.statusTimer !== null) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => this.checkGeometryStatus(false), 2000);
  }

  private updateGeometry(): void {
    this.geometrySource.clear();
    this.startSource.clear();
    if (!this.geometryData) return;
    const allFeatures = new GeoJSON().readFeatures(this.geometryData, { featureProjection: 'EPSG:3857' });
    this.startSource.addFeatures(allFeatures.filter(feature => feature.get('isStartLocation') === true && feature.getGeometry()?.getType() === 'Point'));
    const locations = this.visibleLocations;
    const selectedIds = new Set(locations.map(location => location.candidateId).filter((id): id is string => !!id));
    const features = allFeatures
      .filter(feature => selectedIds.has(String(feature.getId())) && feature.getGeometry()?.getType() !== 'Point');
    const foundIds = new Set(features.map(feature => String(feature.getId())));
    this.source.getFeatures().forEach(feature => {
      const location = feature.get('location') as MapLocation;
      feature.set('missingContour', !location.candidateId || !foundIds.has(location.candidateId));
    });
    this.missingContours = locations.filter(location => !location.candidateId || !foundIds.has(location.candidateId)).length;
    this.geometrySource.addFeatures(features);
  }
}