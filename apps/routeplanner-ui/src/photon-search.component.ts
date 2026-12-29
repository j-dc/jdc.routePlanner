import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output } from '@angular/core';
import { FormsModule } from '@angular/forms';

export interface PhotonLocation {
  label: string;
  latitude: number;
  longitude: number;
}

@Component({
  selector: 'app-photon-search',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
    <form class="manual-search" [class.search-highlight]="highlight" (ngSubmit)="search.emit()">
      <label [for]="inputId">Zoeken in Photon</label>
      <div class="manual-search-controls">
        <input [id]="inputId" name="photon-search" type="search" maxlength="200" autocomplete="off"
          [ngModel]="query" (ngModelChange)="queryChange.emit($event)" [disabled]="disabled || busy">
        <button type="submit" [disabled]="disabled || busy || query.trim().length < 3">{{ busy ? 'Zoeken…' : 'Zoek' }}</button>
      </div>
      <span class="manual-search-caption">Zoekt alleen in de lokale Photon-database voor België.</span>
    </form>
    <p class="manual-search-caption" *ngIf="searched && !results.length">Geen resultaten gevonden.</p>
    <ul class="candidate-list" *ngIf="results.length" aria-label="Zoekresultaten">
      <li class="candidate" *ngFor="let result of results">
        <span class="candidate-content">
          <span class="candidate-topline"><strong>{{ result.label }}</strong></span>
          <span class="candidate-coordinates">{{ result.latitude | number:'1.5-6' }}, {{ result.longitude | number:'1.5-6' }}</span>
          <span class="candidate-invalid" *ngIf="blockedReason(result) as reason">{{ reason }}</span>
        </span>
        <button class="candidate-choose" type="button" (click)="choose.emit(result)"
          [disabled]="disabled || busy || chooseDisabled || !!blockedReason(result)"
          [attr.aria-label]="'Gebruik deze locatie: ' + result.label">Gebruik deze locatie</button>
        <a class="candidate-map-link" target="_blank" rel="noopener noreferrer"
          [href]="'https://www.openstreetmap.org/?mlat=' + result.latitude + '&mlon=' + result.longitude + '#map=18/' + result.latitude + '/' + result.longitude"
          [attr.aria-label]="'Bekijk op OpenStreetMap: ' + result.label">Bekijk op OpenStreetMap <span aria-hidden="true">↗</span></a>
      </li>
    </ul>
  `,
  styles: [':host { display: block; }'],
})
export class PhotonSearchComponent<T extends PhotonLocation> {
  @Input({ required: true }) inputId = '';
  @Input() query = '';
  @Input() busy = false;
  @Input() disabled = false;
  @Input() highlight = false;
  @Input() searched = false;
  @Input() results: T[] = [];
  @Input() chooseDisabled = false;
  @Input() blockedReason: (result: T) => string = () => '';
  @Output() queryChange = new EventEmitter<string>();
  @Output() search = new EventEmitter<void>();
  @Output() choose = new EventEmitter<T>();
}
