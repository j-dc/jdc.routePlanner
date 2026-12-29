import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { CommonModule } from '@angular/common';
import { Component, Input, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { environment } from './environment';
import { PhotonSearchComponent } from './photon-search.component';

export interface FoundLocation {
  label: string;
  street: string;
  houseNumber: string;
  postcode: string;
  municipality: string;
  latitude: number;
  longitude: number;
  osmType: string | null;
  osmId: number | null;
}

export interface ManualEntry {
  name: string;
  packageCount: number;
  comment: string;
  location: FoundLocation;
}

export interface ManualInputState {
  name: string;
  packageCount: number | null;
  comment: string;
  query: string;
  results: FoundLocation[];
  searched: boolean;
  searching: boolean;
  error: string;
  entries: ManualEntry[];
}

export function emptyManualInput(): ManualInputState {
  return { name: '', packageCount: 1, comment: '', query: '', results: [], searched: false, searching: false, error: '', entries: [] };
}

@Component({
  selector: 'app-manual-entry',
  standalone: true,
  imports: [CommonModule, FormsModule, PhotonSearchComponent],
  template: `
    <div class="manual-fields">
      <label>Naam<input name="name" [(ngModel)]="state.name" maxlength="300" [disabled]="disabled"></label>
      <label>Aantal<input name="packageCount" type="number" min="1" step="1" [(ngModel)]="state.packageCount" [disabled]="disabled"></label>
      <label>Opmerking<input name="comment" [(ngModel)]="state.comment" maxlength="300" [disabled]="disabled"></label>
    </div>
    <app-photon-search inputId="delivery-search" [(query)]="state.query" [busy]="state.searching" [disabled]="disabled"
      [searched]="state.searched" [results]="state.results" [chooseDisabled]="!packageCountValid" [blockedReason]="blockedReason"
      (search)="search()" (choose)="choose($event)"></app-photon-search>
    <p class="manual-missing" *ngIf="state.error" role="alert">{{ state.error }}</p>
    <p class="manual-missing" *ngIf="!packageCountValid" role="alert">Geef een geheel aantal van minstens 1 op.</p>

    <p class="mapping-note" *ngIf="!state.entries.length">Nog geen adressen toegevoegd.</p>
    <ol class="manual-list" *ngIf="state.entries.length" aria-label="Ingegeven adressen">
      <li *ngFor="let entry of state.entries; let index = index">
        <div>
          <strong>{{ entry.location.street }} {{ entry.location.houseNumber }}, {{ entry.location.postcode }} {{ entry.location.municipality }}</strong>
          <p>{{ entry.name ? entry.name + ' · ' : '' }}Aantal: {{ entry.packageCount }}{{ entry.comment ? ' · ' + entry.comment : '' }}</p>
        </div>
        <button class="back-button" type="button" (click)="remove(index)" [disabled]="disabled"
          [attr.aria-label]="'Verwijder adres ' + (index + 1)">Verwijder</button>
      </li>
    </ol>
  `,
  styleUrl: './manual-entry.component.css',
})
export class ManualEntryComponent {
  private readonly http = inject(HttpClient);

  @Input({ required: true }) state!: ManualInputState;
  @Input() disabled = false;

  get packageCountValid(): boolean {
    const count = this.state.packageCount;
    return Number.isInteger(count) && count! >= 1 && count! <= 2147483647;
  }

  complete(location: FoundLocation): boolean {
    return [location.street, location.houseNumber, location.postcode, location.municipality].every(value => !!value?.trim());
  }

  readonly blockedReason = (location: FoundLocation): string =>
    this.complete(location) ? '' : 'Onvolledig adres: vul straat, huisnummer en gemeente aan in de zoekopdracht.';

  search(): void {
    const state = this.state;
    const query = state.query.trim();
    if (this.disabled || state.searching || query.length < 3) return;
    state.searching = true;
    state.searched = false;
    state.results = [];
    state.error = '';
    this.http.post<FoundLocation[]>(`${environment.reviewApiUrl}/api/geocode/search`, { query }).subscribe({
      next: results => {
        state.searching = false;
        state.searched = true;
        state.results = results;
      },
      error: (error: HttpErrorResponse) => {
        state.searching = false;
        state.error = error.error?.detail || 'Zoeken in Photon is mislukt.';
      },
    });
  }

  choose(location: FoundLocation): void {
    if (this.disabled || !this.complete(location) || !this.packageCountValid || this.state.entries.length >= 1000) return;
    this.state.entries.push({ name: this.state.name, packageCount: this.state.packageCount!, comment: this.state.comment, location });
    Object.assign(this.state, { ...emptyManualInput(), entries: this.state.entries });
  }

  remove(index: number): void {
    this.state.entries.splice(index, 1);
  }
}
