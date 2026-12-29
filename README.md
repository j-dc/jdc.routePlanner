# Route Planner

Dit project helpt een pakketbezorger om afleverroutes te plannen. Je geeft een lijst met adressen op en kiest hoeveel ritten er nodig zijn of hoeveel chauffeurs beschikbaar zijn. De huidige routeberekening probeert de totale afstand te beperken, met een instelbaar maximaal verschil tussen de totale duren (rijtijd, levertijd en herlaadtijd). Per chauffeur kan een PDF met een geordende afleverlijst worden gemaakt.

Alle effectieve workflowstappen draaien in containers, inclusief de PowerShell-entrypoints. Scripts in `./scripts/` zijn dunne hostlaunchers: `setup.ps1` bouwt centraal alle benodigde containerimages en kan databereiding uitvoeren; `build.ps1` herbouwt alle eigen images zonder buildcache; `start.ps1` start de langlopende services zonder build of health-wait; `stop.ps1` stopt de containers uit beide Compose-stacks; `cleanup.ps1` verwijdert de containers en stacknetwerken zonder volumes of data te wissen; de overige workflow-scripts voeren hun eenmalige workflowcontainer uit met vooraf gebouwde images. De host voert zelf geen workflow- of dataverwerkingslogica uit. Een uitzondering is `devCertificates.ps1`: de optionele installatie van een vertrouwensanker moet op de Windows- of Linux-host gebeuren. De beoogde workflow plant pakketbezorging voor ongeveer 400 adressen en een lijst van ongeveer 10 chauffeurs. Iedere geselecteerde chauffeur krijgt minstens één levering. OSM-data en Valhalla-tegels worden in containers voorbereid of bijgewerkt buiten een normale planningsrun. Adresgeocodering is een aparte stap: OSM-routeringsdata zet adressen niet vanzelf om naar coördinaten.

Herbouw alle eigen images uit de runtime-, setup-, certificaten- en teststack zonder Docker-buildcache:

```powershell
.\scripts\build.ps1
.\scripts\start.ps1
```

`build.ps1` bouwt eerst de gedeelde PowerShell-basisimage. De build kan lang duren en vereist internettoegang. Externe images zonder eigen Dockerfile worden niet herbouwd of expliciet opgehaald. Er worden geen containers gestart of herstart, tests uitgevoerd of kaartdata, geocoderdata of certificaten gegenereerd. De nieuwe images worden pas actief na `start.ps1`; wacht eerst tot lopende taken zijn afgerond. Gebruik `.\scripts\build.ps1 -WhatIf` om de build over te slaan.

## Tests

Voer vanuit PowerShell 7.2 of hoger alle tests uit met:

```powershell
.\scripts\runTests.ps1
```

Kies een of meer onderdelen met bijvoorbeeld `.\scripts\runTests.ps1 -Suite PowerShell,Geometry`. De beschikbare onderdelen zijn `PowerShell`, `Geometry`, `Api`, `Broker`, `Matrix`, `Vroom`, `Routes`, `Pdf`, `Browser`, `Certificates`, `Photon` en `Https`. `-WhatIf` voert geen tests uit. De eerste run bouwt de benodigde testimages en vereist internet; daarna draait de testcode met synthetische gegevens. Docker Compose, een bereikbare Docker-daemon en een amd64-containeromgeving zijn vereist.

Pester 5.7.1 is onderdeel van de testimages; installatie op de host is niet nodig. Op Windows worden vijf Windows-specifieke, gemockte vertrouwensstoretests op de host uitgevoerd, omdat Linux-containers geen Windows-API's bieden. De runner kopieert daarvoor Pester tijdelijk uit de testimage en verwijdert die kopie daarna. Op andere systemen worden deze Windows-specifieke tests overgeslagen.

De `Certificates`- en `Photon`-integratietests hebben toegang tot de Docker-socket nodig om tijdelijke testcontainers te starten. **Deze socket geeft uitgebreide rechten op de Docker-daemon**; voer deze onderdelen uitsluitend uit in een vertrouwde lokale omgeving. Er worden geen echte invoer, uitvoer of certificaten gekoppeld. De tests gebruiken een aparte Compose-projectnaam en het blijvende testvolume `jdc-route-planner-tests-scratch` voor synthetische gegevens en certificaten. De runner verwijdert zijn containers en netwerk, maar geen volumes, testimages of bestaande applicatieservices. Docker Compose kan bij het stoppen van een voltooide testcontainer `Aborting on container exit` tonen; de exitcode bepaalt of de test geslaagd is.

## Ontwikkelcertificaten

Voer optioneel op Windows of Linux met PowerShell 7.2 of hoger, Docker en Docker Compose uit:

```powershell
./scripts/devCertificates.ps1 -WhatIf
./scripts/devCertificates.ps1
```

Het script valideert en start de afzonderlijke stack `compose.certificates.yaml` (project `jdc-route-planner-certificates`). De `dev-certificates`-container bouwt uit Alpine 3.24.4 en de SHA256-gecontroleerde OpenSSL 4.1.1-broncode, destijds de nieuwste uitgave; de eerste build vereist internet. De entrypoints `containers/dev-certificates/start.sh` en `generate.sh` maken offline een root-CA met de naam `Route Planner DEV Root CA` en afzonderlijke servercertificaten voor `routing.localtest.me` en `routing-api.localtest.me`. De root is 1825 dagen geldig, de servercertificaten 365 dagen. De container stopt na afloop; andere Compose-stacks blijven ongemoeid.

De uitvoer staat standaard in `../jdc.routePlanner-private-data/certificates/route-planner-dev/`, buiten de repository. `DEV_CERTIFICATES_DIR` kan een absoluut pad voor de bovenliggende map opgeven. Daarin staan `root-ca.crt`, `root-ca.key` en voor beide hostnamen een `.crt` en `.key` in PEM-formaat. **De privésleutels, inclusief de CA-sleutel, zijn niet versleuteld.** Beperk de toegang tot de opslag en bescherm met name de CA-sleutel; op Linux worden bestanden met beperkte rechten gemaakt, maar controleer op Windows zelf de ACL's van de map. Koppel nooit de hele map aan een runtimecontainer: geef een service alleen het servercertificaat en de privésleutel die zij nodig heeft, nooit de CA-sleutel. Gebruik deze CA nooit voor productie of op een onbetrouwbare machine. Wie de CA-sleutel heeft, kan certificaten uitgeven die de host vertrouwt.

Na generatie vraagt het script afzonderlijk of de publieke root voor de hele computer moet worden vertrouwd; standaard is het antwoord nee. Op Windows vraagt het zo nodig via UAC om administratorrechten en voegt uitsluitend het publieke certificaat toe aan `Cert:\LocalMachine\Root`. Weiger je UAC of mislukt de installatie, dan blijven de gegenereerde certificaten behouden en kun je `-InstallExisting` gebruiken om opnieuw te proberen. Op Linux worden `update-ca-certificates` (Debian/Ubuntu/Alpine) of `update-ca-trust` (Fedora/RHEL) en root of `sudo` gebruikt. Andere Linux-configuraties melden een fout. Sommige applicaties gebruiken een eigen truststore en moeten afzonderlijk worden ingesteld.

Bestaande certificaten worden nooit overschreven. Bij een volgende gewone run controleert de container de volledigheid, geldigheid, hostnamen, certificaatketens en bijbehorende privésleutels en hergebruikt een geldige set. Een onvolledige of ongeldige set geeft een fout en blijft ongewijzigd. Gebruik `./scripts/devCertificates.ps1 -InstallExisting` om alleen de bestaande root te installeren zonder containercontrole; de vraag wordt opnieuw gesteld. Voor vervanging verwijder je eerst bewust het oude vertrouwensanker en de oude map `route-planner-dev` inclusief privésleutels. Op Windows verwijder je het specifieke DEV-rootcertificaat via `certlm.msc`; op Linux verwijder je het bestand `route-planner-dev-<vingerafdruk>.crt` uit de trust-anchor-map en voer je de bijbehorende update-opdracht opnieuw uit. Verwijder geen andere certificaten. Bij een mislukte Linux trust-update meldt het script waar het toegevoegde bestand staat.

Traefik gebruikt de twee servercertificaten en hun privésleutels voor HTTPS op de website en de API. Alleen deze vier bestanden worden read-only aan Traefik gekoppeld; de CA-privésleutel niet. Genereer de certificaten vóór het starten van de services en installeer de DEV-root in de truststore van de computer en, indien nodig, de browser. Start de services opnieuw na vervanging van de certificaten.

Na wijzigingen aan de UI, API of kaart-renderer kunnen alleen de betrokken images worden herbouwd en de bestaande stack opnieuw worden gestart:

```powershell
docker compose -f compose.yaml build routeplanner-ui routeplanner-api render-route-maps
./scripts/start.ps1
```

De Pester 5-tests in `tests/DevCertificates.Tests.ps1` mocken Docker en de trustinstallatie en wijzigen geen systeemcertificaten: `Invoke-Pester ./tests/DevCertificates.Tests.ps1`.
De afzonderlijke containertests in `tests/DevCertificates.Container.Tests.ps1` vereisen Docker en een gebouwde certificaatimage; ze gebruiken alleen tijdelijke, synthetische certificaten. Bouw bijvoorbeeld met `docker build -f containers/dev-certificates/Dockerfile -t routeplanner-dev-cert-test .`, stel `$env:DEV_CERT_TEST_IMAGE = 'routeplanner-dev-cert-test'` in en voer `Invoke-Pester ./tests/DevCertificates.Container.Tests.ps1` uit. Zonder die variabele worden deze integratietests overgeslagen.

## Invoerbestand

De planning ontvangt een puntkomma-gescheiden CSV met deze kolommen en volgorde:

```text
rit;naam;straat;nr.;postcode;gemeente;aantal;bellen;Opmerking;opmerking;klas
```

### Locatie en privacy

Nieuwe invoerversies worden opgeslagen op dit pad, relatief vanaf de repository-root en buiten de projectmap en Git-repository:

```text
../jdc.routePlanner-private-data/input/ritten-<versienaam>.csv
```

De map met private data mag geen onderdeel worden van deze repository of VS Code-workspace. De CSV-bestanden bevatten GDPR-gevoelige gegevens: kopieer ze niet naar de projectmap, testfixtures, logs of prompts. De adrescontrole krijgt de invoermap read-only; de API krijgt alleen deze invoermap schrijfbaar om het gekozen bestand op te slaan. Bewaar ook rapporten, kaarten en adressenlijsten met persoonsgegevens buiten de repository.

Alle uitvoer staat buiten de repository per invoerversie in `OUTPUT_DATA_DIR/<versie>/`. JSON-bestanden en overige versiegebonden uitvoer staan direct in die map; chauffeur-PDF's staan in `OUTPUT_DATA_DIR/<versie>/driver-pdf/`. De containers die deze uitvoer schrijven gebruiken dezelfde niet-root UID/GID `1654:1654`; de uitvoermap en eventuele bestaande versiemappen moeten voor die gebruiker schrijfbaar zijn. Bestaande bestanden die door een andere UID zijn aangemaakt kunnen een afzonderlijke rechtenaanpassing vereisen. Voorbeeld:

```text
<OUTPUT_DATA_DIR>/
  <versie>/
    address-check.json
    matrix.json
    routes.json
    driver-pdf/
      chauffeur-1.pdf
```

Ook de versie `legacy` gebruikt een eigen map. Bestaande bestanden in de oude uitvoerindeling worden niet automatisch gemigreerd of verwijderd.

Open `https://routing.localtest.me` na het starten van de services en klik op **Voeg nieuwe routeplanning toe** naast de keuzelijst. Bestaande planningen kies je in de keuzelijst. Geef eerst de versie een unieke naam van 1 tot 64 tekens: letters zonder accenten, cijfers, spaties, koppeltekens en underscores. De naam begint en eindigt met een letter of cijfer. Gereserveerde namen zoals `new`, `legacy`, `CON`, `NUL`, `COM1` en `LPT1` zijn niet toegestaan; namen worden ongeacht hoofdletters op duplicaten gecontroleerd. De naam wordt ook gebruikt voor het invoerbestand en de uitvoermap; bestaande bestanden en uitvoermappen worden niet overschreven. Selecteer daarna een UTF-8-CSV met een kopregel (maximaal 10 MB). Het bronbestand wordt uitsluitend lokaal in de browser gelezen. Kies eerst de vier adreskolommen en daarna de kolommen voor het aantal pakketten en `Opmerking`. Vanaf de adreskolommen staat onderaan een voorbeeld van de eerste tien leveringen; met **Vorige** kun je eerdere keuzes wijzigen. Ontbrekende of ongeldige aantallen worden bij de extra kolommen gemeld; kies desgewenst om uitsluitend die aantallen door 1 te vervangen. Geldige aantallen blijven behouden. Alleen de omgezette CSV wordt via de lokale API verzonden. De overige velden `rit`, `naam`, `bellen`, `opmerking` en `klas` blijven behouden als ze exact zo in de CSV voorkomen; ontbrekende velden blijven leeg. De afzonderlijke `Opmerking` en `opmerking` blijven onderscheiden. Niet-gekozen en niet-herkende bronkolommen worden niet meegenomen. Invoer met ontbrekende adresvelden, ongeldige pakketaantallen of foutieve rijen wordt niet opgeslagen. De API maakt de invoerversie atomair via `POST /api/versions?name=<URL-gecodeerde-naam>` en geeft de beschikbare namen via `GET /api/versions`. Bestaande versies met UTC-tijdstempels blijven ongewijzigd beschikbaar; een bestaand `ritten.csv` verschijnt als **Bestaande invoer** met sleutel `legacy`. Bestaande versies worden niet automatisch hernoemd.

Via **Beheer routeplanningen** bekijk je per planning het aantal leveringen en de stand van de adrescontrole. Je kunt een planning openen of na expliciete bevestiging definitief verwijderen. Daarbij verwijdert de API het invoerbestand, de review en bijbehorende reviewarchieven en de versiegebonden uitvoermap met instellingen, kaarten en andere resultaten. Andere planningen, OSM-data en Docker-volumes blijven behouden; oude bestanden buiten de versiegebonden uitvoermap worden niet automatisch verwijderd. Verwijderen wordt geweigerd zolang een taak voor die planning actief is of een taakstatus niet kan worden gecontroleerd. Start geen handmatige containers voor dezelfde planning tijdens het verwijderen: die omzeilen de API-vergrendeling. Als een bestandsfout de verwijdering onderbreekt, kunnen sommige bestanden al verdwenen zijn; de melding vraagt om opnieuw te proberen. De API biedt `GET /api/versions/<sleutel>/summary` en `DELETE /api/versions/<sleutel>`; veilige voorbeelden staan in `tests/planning-management.http`.

In plaats van een CSV-bestand kun je na de naam ook **Adressen manueel ingeven** kiezen. Vul per levering eventueel naam en opmerking en het aantal in, typ het adres bij **Zoeken in Photon** en druk op **Zoek** (`POST /api/geocode/search` in de lokale Photon). **Gebruik deze locatie** voegt het gevonden adres als levering toe. Alleen resultaten met straat, huisnummer, postcode en gemeente zijn te kiezen; adressen die Photon niet vindt, kunnen niet manueel worden toegevoegd (gebruik daarvoor de CSV-upload). **Invoer opslaan** (`POST /api/manual-versions`, maximaal 1000 adressen) maakt hetzelfde CSV-formaat aan. De gekozen locaties worden als `address-selections-<sleutel>.json` in de review-volume bewaard en na de automatische adrescontrole als bevestigd overgenomen. Niet-opgeslagen invoer blijft niet bewaard na herladen.

Na het opslaan verschijnt een tijdelijke bevestiging en opent Geocoding automatisch. Ontbreekt voor de geselecteerde versie een adrescontrole, dan wordt die automatisch gestart zodra de controleservice beschikbaar en vrij is. Tijdens het controleren toont de website hoeveel CSV-records zijn verwerkt, inclusief ongeldige records. De versiegebonden `address-check-progress.json` bevat alleen een unieke controle-ID en aantallen, geen adressen. Een mislukte start of controle wordt gemeld en kan handmatig opnieuw worden geprobeerd. De API controleert of Photon beschikbaar is en vraagt de interne broker om de voorbereide `check-addresses`-container te starten. Na de automatische controle wordt direct de review geladen; exitcode `2` betekent dat adressen nog moeten worden beoordeeld. Pas wanneer alle adressen een bevestigde locatie hebben, vraagt de website de broker om de aparte `extract-osm-geometry`-container te starten. Openstaande en onopgeloste adressen blokkeren dit; ook een handmatige start wordt gecontroleerd. De website wacht bij een bezette container en meldt fouten met een mogelijkheid om opnieuw te proberen. De status blijft via de containerstatus en het taakvolume beschikbaar na een API- of brokerherstart.

Iedere Photon-zoekopdracht (startlocatie, manuele invoer en adresreview) gebruikt hetzelfde paneel **Zoeken in Photon**, met elk resultaat in een eigen kaart met de knop **Gebruik deze locatie**.

Bij de adresreview bevestigt **Gebruik deze locatie** de betreffende kandidaat direct; kandidaten met ongeldige coördinaten kunnen niet worden gekozen. De opslagbevestiging verschijnt tijdelijk als popup zonder de inhoud te verschuiven. Het detailpaneel toont alleen een levering uit het actieve filter; is het filter leeg, dan kan een ander filter worden gekozen. Handmatig gevonden resultaten verschijnen bovenaan en krijgen dezelfde gekleurde rand als het zoekpaneel, ook wanneer een resultaat al in de kandidatenlijst staat. Een reviewnotitie kan vooraf worden ingevuld en is verplicht bij **Markeer onopgelost**.

De geometriecontainer leest de lokale PBF uit `OSM_DATA_DIR` read-only en haalt de bevestigde OSM-ID's uit de actuele review met `osmium getid` en `osmium export`. Referenties worden uit hetzelfde bestand opgehaald; er is geen netwerktoegang. Ze bewaart `osm-geometry.geojson` naast het rapport in `OUTPUT_DATA_DIR/<sleutel>/`. De lokale API levert dit via `GET /api/versions/<sleutel>/osm-geometry` en weigert een bestand dat niet bij het actuele rapport en de actuele review hoort. Oudere geometriebestanden zonder reviewvingerafdruk worden opnieuw gemaakt. In `metadata` staan ontbrekende objecten en kandidaten zonder bruikbare OSM-ID, inclusief hun CSV-recordnummers. Een OSM-node blijft een punt; niet iedere node heeft een gekoppelde gebouwcontour. Niet-multipolygonrelaties en onvolledige of ontbrekende geometrieën worden als ontbrekend gemeld. De Photon-dump en de lokale PBF kunnen van verschillende momenten zijn. Bij ontbrekende geometrie of contouren biedt de kaart een knop om de lokale geometrie opnieuw te berekenen; na voltooiing wordt de kaartlaag automatisch ververst.

Voor een bestaande versie met een volledig bevestigde review kan de geometrie afzonderlijk worden gemaakt of na een PBF-update worden vernieuwd, zonder de review te vervangen:

```powershell
docker compose -f compose.yaml run --rm --no-deps -e CHECK_ADDRESSES_VERSION=20261117T1234561234567Z extract-osm-geometry
```

De adrescontrole kan ook handmatig met de sleutel uit het versiemenu worden gestart, bijvoorbeeld:

```powershell
./scripts/checkAddresses.ps1 -Version '20261117T1234561234567Z'
```

Zonder `-Version` controleert de launcher uitsluitend de oudere `legacy`-invoer. Kies daarna dezelfde versie in de website om haar geocodingreview te openen.

De API draait als niet-rootgebruiker en moet in de geconfigureerde `INPUT_DATA_DIR` bestanden kunnen aanmaken. De integratietests in `tests/InputCsv.Api.Tests.mjs` gebruiken Node.js 26.13.1 en een afzonderlijke API-container met uitsluitend tijdelijke, schrijfbare testmappen voor `/input`, `/source` en `/review`; koppel de echte privémappen nooit aan deze test. De testcontainer deelt het netwerk en dezelfde tijdelijke bind mounts voor `/input` en `/source`, en voert `node --test` uit. `tests/PhotonStub.mjs` biedt een lokale stub voor een geïsoleerde adrescontroletest.

De automatische start vereist toegang tot de Docker-daemon. Alleen `address-check-broker` krijgt `/var/run/docker.sock`; de API bereikt de broker via een apart intern netwerk, zonder gepubliceerde brokerpoort. De broker accepteert alleen geldige versies en controleert de Compose-project- en servicelabels voordat hij de vaste containers `jdc-route-planner-check-addresses-1`, `jdc-route-planner-extract-osm-geometry-1` en `jdc-route-planner-render-route-maps-1` start. Overschrijf daarom de Compose-projectnaam niet. De broker en de jobs delen het beheerde volume `address-check-jobs` voor de versiesleutel; de jobs mounten dit read-only. `start.ps1` en `reviewAddresses.ps1` maken de jobcontainers vooraf aan zonder deze te starten. Photon en de overige services blijven draaien na afloop.

**Beveiliging:** toegang tot de Docker-socket is in de praktijk gelijkwaardig aan beheerderstoegang tot de Docker-host, ook bij een niet-rootcontainer. Gebruik deze configuratie alleen op een vertrouwde lokale machine, scherm de lokale API af voor onbevoegden en publiceer de broker nooit extern. De socket moet lokaal op `/var/run/docker.sock` beschikbaar zijn. Docker Desktop gebruikt doorgaans socketgroep `0`; stel op Linux `DOCKER_SOCKET_GID` in op de numerieke groep die schrijfrechten op de socket heeft. Een externe Docker-daemon wordt niet ondersteund. De broker heeft geen directe toegang nodig tot de invoer- of rapportmappen.

De broker-integratietests in `tests/AddressCheckBroker.Tests.mjs` gebruiken een nep-Docker-socket en synthetische gegevens. Bouw hiervoor eerst de API-image en vervolgens `tests/Dockerfile.broker-tests`; die testimage gebruikt een Debian Node-build omdat Node in de niet-Alpine .NET-runtime moet kunnen draaien. Koppel nooit de echte Docker-socket aan deze test.

## Entrypoints

De namen hieronder zijn de container-entrypoints. `CheckAddresses`, `UpdateGeocodeDatabase`, de adresreview, matrixberekening, voorlopige route-indeling en chauffeur-PDF's zijn geïmplementeerd; de overige entrypoints zijn nog voorstellen. Alle runtime-services staan samen in `compose.yaml`. De setup-jobs FetchOsm en UpdateGeocodeDatabase staan apart in `compose.setup.yaml`. De workflow-scripts in `./scripts/` zijn dunne hostlaunchers; het effectieve werk gebeurt in containers. `devCertificates.ps1` is de hierboven beschreven hostuitzondering. `./scripts/setup.ps1` valideert en bouwt de runtime-images, haalt Traefik op, bouwt beide setup-jobs, controleert het OSM-extract en bouwt daarna Valhalla-tegels als die ontbreken. Bestaande tegels blijven behouden, tenzij `-Force` is opgegeven. Vervolgens controleert setup de Photon-database. Setup start geen langlopende services. `./scripts/start.ps1` start Photon, Valhalla, de matrix-, VROOM- en PDF-worker, de reviewwebsite, API en Traefik uit de hoofdstack met bestaande images; het voert geen build, pull of health-wait uit. De overige workflowlaunchers gebruiken eveneens uitsluitend vooraf gebouwde images. `./scripts/checkAddresses.ps1` start de adrescontrole met Photon uit de hoofdstack. `./scripts/reviewAddresses.ps1` start Photon en de reviewservices uit diezelfde stack en start ook Valhalla voor matrixberekeningen. `./scripts/updateGeocodeDatabase.ps1` voert de database-updatejob uit `compose.setup.yaml` uit en stopt/herstart Photon zo nodig in `compose.yaml`.

`./scripts/stop.ps1` stopt alle containers uit `compose.yaml` en `compose.setup.yaml`, inclusief het maintenance-profiel. Het script valideert beide Compose-configuraties en controleert de Docker-daemon. Het gebruikt `docker compose stop`, niet `down`: containers blijven behouden en volumes, invoerbestanden, rapporten, OSM-data en Photon-data worden niet verwijderd. Gebruik `./scripts/stop.ps1 -WhatIf` om de actie eerst te simuleren; `-Confirm` vraagt bevestiging.

`./scripts/cleanup.ps1` verwijdert de containers en netwerken uit beide Compose-stacks, inclusief het maintenance-profiel en eventuele verweesde projectcontainers. Het gebruikt `docker compose down --remove-orphans`, zonder `--volumes`: Compose-volumes en bind-mounted invoer, uitvoer, OSM- en Photon-data blijven bestaan. Omdat containers hiermee worden verwijderd, vraagt het script standaard om bevestiging. Gebruik `./scripts/cleanup.ps1 -WhatIf` om de actie eerst te simuleren.

| EntryPoint | Moment | Verantwoordelijkheid in de container |
| --- | --- | --- |
| `FetchOsm` | Eenmalig of bij handmatig verversen | Downloadt het Geofabrik België-extract dat West-Vlaanderen omvat, controleert de MD5 en bewaart de brondata in beheerde opslag. |
| `BuildValhallaTiles` | Eenmalig of na wijzigingen aan data/configuratie | Bouwt of ververst Valhalla-tegels uit het OSM-extract. |
| `UpdateGeocodeDatabase` | Eenmalig en bij een databaseresfresh | Downloadt de officiële Photon Europa-dump, controleert de checksum en importeert alleen landcode `BE` naar een nieuwe lokale database. |
| `CheckAddresses` | Voor iedere planning | Wordt handmatig of via API en interne broker per versie gestart. Valideert de exacte CSV-header en rijen en geocodeert via Photon op het interne Compose-netwerk; dedupliceert identieke aanvragen, herhaalt tijdelijke fouten begrensd en accepteert alleen unieke exacte adresmatches. Overige kandidaten en foutredenen komen in het rapport voor handmatige controle. |
| `extract-osm-geometry` | Na bevestiging van alle adressen of bij een expliciete herberekening | De PowerShell-entrypoint haalt geselecteerde objecten en hun referenties uit de lokale PBF met Osmium en bewaart geometrieën en ontbrekende objecten als versiegebonden GeoJSON. De container heeft geen netwerktoegang. |
| `ReviewAddresses` | Na iedere geocodingrun | Toont het bronadres en Photon-kandidaten in een lokale Angular-website. De .NET API bewaart bevestigde kandidaatkeuzes en coördinaten, of een onopgeloste beslissing met notitie. |
| `matrix-worker` (`--matrix-worker`) | Na een volledig bevestigde review | Berekent met Valhalla een afstands- en tijdmatrix en schrijft een VROOM-matrixfragment naar de externe uitvoermap. |
| `vroom-worker` (`server.mjs`) | Na een actuele matrix | Verdeelt en ordent alle leveringen met VROOM en een balansheuristiek; bewaart voorlopige route-indeling en status buiten de repository. |
| `render-route-maps` (`entrypoint.mjs`) | Handmatig na een actuele routeberekening | Opent de website in Chromium en bewaart per chauffeur een PNG van de kaart; de broker start de vooraf voorbereide container. |
| `driver-pdf` | Handmatig na een actuele routeberekening en het renderen van routekaarten | Maakt per chauffeur een PDF met de bijbehorende kaart, leveringen in stopvolgorde en navigatielinks. |
| `CreateComparisonReport` | Na het maken van de routes | Groepeert de bestaande routes op `rit`, berekent hun afstanden met Valhalla en maakt een vergelijkingsrapport met een OSM-kaart van de bestaande routes, een aparte kaart van alle berekende routes, afstand per route, totalen en het afstandsverschil. |

Photon draait samen met de reviewwebsite, API en Traefik in `compose.yaml`. Het is alleen via Traefik bereikbaar op `http://photon.localtest.me`; de containerpoort wordt niet rechtstreeks op de host gepubliceerd. Adressen gaan daardoor niet naar de publieke Photon-API. De updater gebruikt de Europese Photon 1.x JSON-dump als bron, maar geeft bij import `-country-codes BE` mee; alleen Belgische gegevens worden in de actieve Photon-index gezet. De Europese dump is ongeveer 13,4 GB gecomprimeerd en staat, samen met de index, in beheerde opslag buiten de repository. Voor de eerste import is extra schijfruimte nodig voor de download en stagingdatabase. De update bouwt eerst een nieuwe index en wisselt die pas na een geslaagde import; de vorige index blijft beschikbaar voor rollback.

Photon draait als UID en GID `10001`. Setup en `updateGeocodeDatabase.ps1` starten eerst de netwerkloze `prepare-geocoder-storage`-job uit de setup-stack. Deze draait tijdelijk als root met alleen de capabilities voor bestandsrechten en past de eigenaar en rechten aan van de geocodermap en bestaande gewone bestanden en mappen in `downloads` en `current`, zodat Photon ze kan gebruiken. Symbolische links worden niet gevolgd; links of bestanden op de plaats van `downloads` of `current` worden geweigerd. Rollbackmappen blijven onaangeroerd. `GEOCODER_DATA_DIR` (standaard `../jdc.routePlanner-private-data/geocoder`) moet daarom uitsluitend voor Photondata worden gebruikt. Onder rootless Docker, user namespace-remapping of bij externe bestandssystemen moet de daemon deze rechten kunnen aanpassen; anders stopt setup met een foutmelding.

De geïsoleerde permissietest `node --test tests/Photon.Permissions.Tests.mjs` vereist Node.js, een werkende Docker-daemon en de vooraf gebouwde setup-image `jdc-route-planner-setup-update-geocode-database`. De test gebruikt alleen tijdelijke testmappen en heeft geen netwerktoegang. De PowerShell-orchestratietest `Invoke-Pester ./tests/Photon.Setup.Tests.ps1` gebruikt Pester 5 en mockt Docker.

`./scripts/fetchOsm.ps1` start de `fetch-osm`-service uit `compose.setup.yaml`. Dezelfde setup-stack bevat de Photon-database-updatejob onder het profiel `maintenance`. De OSM-container downloadt bij iedere handmatige start de nieuwste Geofabrik België-PBF (`https://download.geofabrik.de/europe/belgium-latest.osm.pbf`), verifieert de gepubliceerde MD5 en vervangt de bestaande extract pas na een geslaagde controle. Dit extract dekt heel België en daarmee West-Vlaanderen; het kan dus groter zijn dan het servicegebied. De PBF en `fetch-metadata.json` worden buiten de repository opgeslagen in `../jdc.routePlanner-private-data/osm`; `OSM_DATA_DIR` kan dit pad aanpassen. Downloaden van de brondata bouwt geen Valhalla-tegels. OSM-data © OpenStreetMap contributors, beschikbaar onder de ODbL; zie https://www.openstreetmap.org/copyright.

De Photon-updater logt de huidige fase naar de containeruitvoer. Tijdens downloaden toont `curl` een percentagebalk; tijdens het importeren toont `pv` elke vijf seconden een percentagebalk naar stderr, die Docker ook in de containerlogs verzamelt. Dit meet de invoerstroom, niet de interne indexeringsfase van OpenSearch. Bekijk de uitvoer van `./scripts/updateGeocodeDatabase.ps1` of `docker compose --profile maintenance -f compose.setup.yaml logs -f update-geocode-database` om voortgang te volgen.

De adrescontrole gebruikt de gedeelde PowerShell-base-image uit `containers/powershell/Dockerfile`: Alpine 3.24.4 met de officiële PowerShell 7.7.0 musl-x64-archive. De SHA256 wordt vóór installatie gecontroleerd. De base ondersteunt momenteel `amd64`. De Photon-container gebruikt Alpine 3.24.3, met Bash en Java 21; de Photon-entrypoint is `containers/photon/entrypoint.sh`.

Genereer eerst de ontwikkelcertificaten met `./scripts/devCertificates.ps1` en voer daarna `./scripts/setup.ps1` uit. Setup bouwt alle images uit `compose.yaml` en `compose.setup.yaml`, haalt de Traefik-image op en controleert daarna het OSM-extract en de Belgische Photon-index. Ontbrekende OSM- en Photondata worden opgehaald en ontbrekende Valhalla-tegels worden gebouwd; bestaande data blijft zonder prompt behouden. Gebruik `./scripts/setup.ps1 --force` (of PowerShell-native `./scripts/setup.ps1 -Force`) om bestaande OSM- en Photondata te verversen en Valhalla-tegels opnieuw te bouwen. Setup start geen services. `./scripts/start.ps1` start de services uit `compose.yaml` met `--no-build --pull never --detach`, zonder op healthchecks te wachten. De overige scripts bouwen of pullen geen images; voer setup opnieuw uit als een image is gewijzigd. `./scripts/checkAddresses.ps1 -Version <sleutel>` wacht wel op een gezonde Photon-service voordat de adrescontrole wordt uitgevoerd en stopt Photon na afloop als deze launcher hem zelf heeft gestart. De input wordt read-only gemount vanaf `../jdc.routePlanner-private-data/input`; het rapport wordt geschreven naar `OUTPUT_DATA_DIR/<sleutel>/address-check.json`, standaard buiten de repository. De oudere `legacy`-versie gebruikt `ritten.csv` en `OUTPUT_DATA_DIR/legacy/address-check.json`. Deze paden zijn relatief aan de repository-root en kunnen met `INPUT_DATA_DIR`, `OUTPUT_DATA_DIR` en `GEOCODER_DATA_DIR` worden aangepast. De exitcode van de adrescontrole is `0` wanneer alle adressen eenduidig zijn gevonden, `2` bij ongeldige/onopgeloste/ambigue records en `3` bij een geocoderfout. Configuratie- en inputfouten geven exitcode `1`.

Voer na `./scripts/checkAddresses.ps1` `./scripts/reviewAddresses.ps1` uit. De website is beschikbaar op `https://routing.localtest.me`, de API op `https://routing-api.localtest.me` en Photon op `http://photon.localtest.me`. Traefik gebruikt een statische configuratie zonder Docker-socket en publiceert alleen op `127.0.0.1:80` en `127.0.0.1:443`; `localtest.me` resolveert naar localhost. Beide poorten moeten vrij zijn. Poort 80 biedt geen HTTP-route naar de website of API. Binnen het Docker-netwerk gebruiken Traefik en de kaart-renderer wel HTTP naar de niet-gepubliceerde UI- en API-containers; dit is geen end-to-end-versleuteling tussen containers. Traefik krijgt uitsluitend `DAC_READ_SEARCH` boven op zijn afgeschermde configuratie, zodat het op Linux ook privésleutels met bestandsmodus 600 van de hostgebruiker kan lezen. De API leest het geocodingrapport read-only, schrijft de invoer in de apart gemounte invoermap en bewaart de review in de beheerde Docker-volume `jdc-route-planner-review-data`. Per versie staan instellingen als `settings.json` in `OUTPUT_DATA_DIR/<sleutel>/` met de vorm `{"StartLocation": {...}, "Settings": {"sleutel": "waarde"}}`; oudere platte bestanden worden bij het lezen als `Settings` geïnterpreteerd. De startlocatie wordt eerst via de lokale Photon gezocht (`POST /api/versions/<sleutel>/start-location/search` met `{"query":"..."}`) en daarna bewaard met `PUT|GET|DELETE /api/versions/<sleutel>/start-location`. De API is daarom schrijfbaar op de uitvoermap. `GET /api/versions/<sleutel>/settings` geeft het hele document; `GET|PUT|DELETE /api/versions/<sleutel>/settings/<key>` beheert de tekstwaarden (PUT-body: `{"value":"..."}`; sleutel `[A-Za-z0-9_.-]{1,64}`, waarde maximaal 1000 tekens). Per versie staat de review in de afzonderlijke review-volume als `/review/address-review-<sleutel>.json`; voor `legacy` blijft dit `/review/address-review.json`. Eerdere reviews worden gearchiveerd wanneer het bijbehorende bronrapport of de CSV verandert. Nieuwe geocodingrapporten bevatten een SHA-256 van de invoer, zodat review van een verouderd rapport wordt geweigerd. Oudere rapporten zonder hash worden gecontroleerd op basis van bestandswijzigingstijden. De CSV-rij is de enige reviewidentiteit binnen een versie; `rit` wordt niet als sleutel of reviewlabel gebruikt omdat routegroepen later kunnen wijzigen. De review bevat per CSV-rij de beslissing, gekozen kandidaat en bevestigde coördinaten. Records die onopgelost blijven blokkeren de volgende planningsstap. Latere plannercontainers moeten deze volume read-only mounten en alleen geaccepteerde records gebruiken.

Bij een nieuwe Routeplanning vraagt een wizard achtereenvolgens de startlocatie, het aantal chauffeurs, de capaciteit en de laadtijd van het depot. Er is precies één startlocatie: zoeken in Photon kan pas weer nadat de huidige met **Verwijderen** is gewist. De capaciteit geldt voor iedere chauffeur en is het maximum aantal pakketten per rit; de laadtijd geldt bij tussentijdse terugkeer naar het depot. Het maximale tijdsverschil staat in de wizard standaard op 20 minuten en kan daar of later worden aangepast. Elke stap wordt opgeslagen; na een onderbreking blijven de ingevoerde waarden beschikbaar. Na afronding zijn alle waarden via **Instellingen** te wijzigen. Versies met een bestaande startlocatie en geldig chauffeursaantal blijven zonder wizard beschikbaar en behouden hun instellingen.

**Aantal Chauffeurs** wordt per versie als positieve gehele tekstwaarde onder de sleutel `nmbDrivers` opgeslagen en mag niet groter zijn dan het aantal leveringen. **LeverTijd (sec)** wordt als positief geheel aantal seconden onder `serviceSeconds` opgeslagen; zonder sleutel gebruikt de berekening 60 seconden. **Capaciteit** (`Capacity`) is positief en staat standaard op 60. **Laadtijd depot (sec)** (`reloadSeconds`) is niet-negatief en staat standaard op 10. **Maximaal tijdsverschil (min)** (`maxDifferenceMinutes`) is niet-negatief; nul vereist gelijke totale duren. Nieuwe wizards slaan standaard 20 op. Om bestaande planningen niet te wijzigen blijft voor oudere versies zonder deze sleutel de eerdere rekenwaarde 30 minuten gelden. Deze waarden mogen maximaal 2147483647 zijn. De wizardstatus staat per versie onder `routeSetupState`.

Na een volledig afgeronde review toont **Routeplanning** met OpenLayers alle bevestigde leverlocaties en beschikbare lokale objectcontouren op een OpenStreetMap-kaart. Leveradressen worden standaard afzonderlijk weergegeven; via **Kaartopties** kan clustering worden ingeschakeld. Samenvallende locaties blijven samen aanklikbaar; ontbrekende coördinaten en contouren worden gemeld. **Bereken Matrix** start via `POST /api/versions/<sleutel>/matrix-calculation` een asynchrone berekening; `GET` op hetzelfde pad geeft de status. **Bereken route** gebruikt `POST /api/versions/<sleutel>/route-calculation`; `GET` op hetzelfde pad geeft de status en `GET /api/versions/<sleutel>/routes` geeft uitsluitend een actueel resultaat. Beide knoppen zijn uitgeschakeld zolang de bijbehorende berekening loopt of de status onbekend is. De website toont per chauffeur totale duur, rijtijd, levertijd, afstand en CSV-recordnummers in stopvolgorde. De achtergrondtegels komen momenteel rechtstreeks van de publieke OpenStreetMap-tegelserver, niet uit de lokale PBF; de browser deelt daarbij zijn IP-adres en het bekeken kaartgebied met die server. De adressen en coördinaten zelf worden niet als adreszoekopdracht verzonden. Voor volledig lokale kaartweergave is een eigen tegelservice nodig.

De aparte `matrix-worker` gebruikt geen Docker-socket. Hij controleert de bereikbaarheid van Valhalla en verwerkt maximaal 20 bronnen en 20 doelen per matrixaanvraag. Valhalla 3.9.3 gebruikt het profiel `auto` met `shortest: true`; de configuratie moet ten minste 400 matrixparen per aanvraag toestaan en alle punten bestrijken. Onbereikbare verbindingen, ongeldige antwoorden, servicefouten en een gewijzigde review tijdens de berekening leiden tot een foutstatus, niet tot een gedeeltelijke matrix. De worker schrijft atomair `matrix.json` en `matrix-status.json` in `OUTPUT_DATA_DIR/<sleutel>/`. De map moet ook voor de niet-rootgebruiker van de worker schrijfbaar zijn. De bestanden bevatten gevoelige locatiegegevens en blijven buiten de repository. Een onderbroken berekening wordt na een workerherstart als mislukt gemeld. Een eerder resultaat kan bij een mislukte herberekening blijven bestaan: gebruik het alleen wanneer de API-status `completed` is. Na wijziging van review of startlocatie wordt die status `stale` en is een nieuwe berekening nodig.

Het matrixresultaat is een VROOM-fragment: `matrices.car.durations` bevat gehele seconden, `distances` gehele meters en `costs` dezelfde afstanden. `metadata.locations` koppelt elke matrixindex aan een `csvRecordNumber` en coördinaten; iedere CSV-rij heeft een eigen index, ook bij identieke coördinaten. De matrixworker vraagt Valhalla per unieke coördinaat op en vult de kosten daarna terug in voor elke oorspronkelijke matrixindex, zodat samenvallende locaties dezelfde matrixkosten hebben. De startlocatie is verplicht en staat eerst met `csvRecordNumber: null`. Zonder startlocatie kan geen matrixberekening worden gestart; bestaande matrices zonder startlocatie zijn verouderd. De metadata bevat ook de review- en locatiefingerprints.

De aparte `vroom-worker` gebruikt de officiële, gepinde `ghcr.io/vroom-project/vroom-docker:v1.15.0`-image met Node en VROOM; een Alpine-variant met dezelfde VROOM-runtime en native afhankelijkheden is niet geverifieerd. Hij heeft geen Docker-socket of gepubliceerde hostpoort en communiceert met de API via het interne `route-planning`-netwerk. Voor de routegeometrie bereikt hij ook de lokale Valhalla-service via het standaardnetwerk. De API vereist een actuele matrix, een ingestelde startlocatie en een opgeslagen positief `nmbDrivers` dat niet groter is dan het aantal leveringen. De kolom `aantal` moet voor iedere levering een positief geheel aantal pakketten bevatten dat niet groter is dan `Capacity`; lege, ongeldige en te grote aantallen leiden tot een fout met het CSV-recordnummer. Leveringen worden niet gesplitst.

VROOM plant capaciteitsbegrensde retourritten vanaf het depot; resterende leveringen worden in volgende rondes gepland. De ritten worden daarna over de chauffeurs verdeeld. Tussen twee ritten van dezelfde chauffeur vindt een terugkeer naar het depot plaats; de rijafstand en rijtijd van die terugkeer en de ingestelde herlaadtijd worden meegerekend. Voor vertrek van de eerste rit en na de laatste rit wordt geen herlaadtijd toegevoegd. Per bezoek aan een leverlocatie wordt de ingestelde levertijd gerekend. Direct opeenvolgende leveringen met exact dezelfde bevestigde coördinaten vormen één bezoek; na vertrek en terugkeer telt een nieuw bezoek, ook na een depotbezoek. Een levering op de startlocatie telt ook als bezoek, maar het vertrek en de terugkeer zonder levering niet. VROOM krijgt de levertijd als `setup` en gebruikt voor samenvallende punten één locatie-index, na controle dat hun matrixkosten overeenkomen; de oorspronkelijke CSV-records en matrixindexen blijven afzonderlijk in de uitvoer.

Als minstens één CSV-record een ingevulde `rit` heeft, berekent de worker daarnaast de oude route-indeling: elke verschillende `rit` is een chauffeur en behoudt zijn eigen leveringen. VROOM optimaliseert per chauffeur de stopvolgorde op afstand en plant zo nodig meerdere capaciteitsbegrensde depotritten; dit is een heuristiek en garandeert geen globaal optimum. Dezelfde matrix, start- en eindlocatie, levertijd en herlaadtijd gelden als bij de nieuwe indeling; het ingestelde maximale tijdsverschil beperkt de oude indeling niet. Beide tekstoverzichten vermelden de totale afstand en de totale duur als som van de chauffeursduren, naast de details per chauffeur. Records zonder `rit` worden daarin expliciet als niet toegewezen gemeld en maken het oude overzicht onvolledig. Zonder ingevulde `rit` wordt geen oude indeling berekend of getoond. Oudere resultaten zonder deze indeling moeten opnieuw worden berekend.

Een begrensde lokale zoekheuristiek probeert vervolgens het ingestelde maximale verschil tussen de langste en kortste totale duur per chauffeur (rijtijd, levertijd en herlaadtijd over alle ritten) te bereiken en daarna binnen die grens de totale afstand te verkleinen, zonder de capaciteit te overschrijden. Bij gelijke afstand krijgt een kleiner duurverschil voorrang. Dit is geen bewijs van een globaal optimale oplossing. Iedere chauffeur krijgt minstens één levering en iedere levering precies één keer. Als de heuristiek geen volledige verdeling binnen het ingestelde tijdsverschil vindt, wordt een fout gemeld, geen gedeeltelijk resultaat.

De worker schrijft atomair `routes.json` en `routes-status.json` in `OUTPUT_DATA_DIR/<sleutel>/`. De uitvoer bevat per chauffeur `trips` met pakketlading, geordende stops en afstand en rijtijd per rit, en daarnaast de totale rijtijd, levertijd, herlaadtijd, duur en afstand. De vlakke `stops`-lijst blijft beschikbaar; iedere stop bevat CSV-recordnummer, matrixindex, pakketaantal en toegerekende levertijd. Metadata bevat onder meer de hashes van de invoer en matrix en de gebruikte instellingen. De API controleert of invoer, matrix, review, startlocatie en instellingen nog overeenkomen; na wijzigingen is een nieuwe berekening nodig. Routebestanden met de vorige optimalisatiemethode worden als verouderd beschouwd. Een mislukte of onderbroken berekening kan een ouder bestand laten staan: gebruik uitsluitend resultaten waarvoor de API-status `completed` is.

De kaart toont actuele berekende routes per chauffeur in een eigen kleur, inclusief de tussentijdse depotritten. Selecteer een chauffeur boven de kaart om alleen diens route, leverlocaties en beschikbare contouren te tonen; met **Alle routes** verschijnt het volledige overzicht opnieuw. Via `GET /api/versions/<sleutel>/route-geometry` vraagt de worker de weggeometrie voor elke opeenvolgende verbinding op bij de lokale Valhalla-service met hetzelfde `auto`-profiel en `shortest`-instelling als de matrix. De kaart wacht op alle verbindingen en toont bij een fout geen gedeeltelijke routes; de geometrie wordt op verzoek opnieuw opgehaald en niet opgeslagen. Vanaf de zeventiende chauffeur worden de 16 kleuren herhaald. De voorlopige indeling bevat nog geen turn-by-turngegevens of vergelijking met de menselijke baseline en is geen volledig afleverplan. De synthetische `tests/VroomWorker.Tests.mjs` voert VROOM in de gebouwde workerimage uit zonder privégegevens of Docker-socket; `tests/RouteGeometry.Tests.mjs` gebruikt een synthetische Valhalla-stub.

**Render route kaarten** start via `POST /api/versions/<sleutel>/route-maps` de kortlopende `render-route-maps`-container; `GET` op hetzelfde pad geeft de status. De browser opent de bestaande website, wacht zo nodig tot de lokale geometrie klaar is, selecteert achtereenvolgens elke chauffeur en slaat de kaart met OpenStreetMap-attributie op als `OUTPUT_DATA_DIR/<sleutel>/route-maps/chauffeur-<nummer>.png`. De container gebruikt publieke OpenStreetMap-tegels: de tegelserver ontvangt zijn IP-adres en het bekeken kaartgebied. De afbeeldingen bevatten afgeleide locatiegegevens en moeten buiten de repository worden beveiligd. Een volledige geslaagde generatie vervangt de vorige; bij een fout of gewijzigde planning blijft de vorige generatie behouden. Bouw de images met `setup.ps1` en bereid de jobcontainer voor met `start.ps1` of `reviewAddresses.ps1`. De broker start uitsluitend de vaste Compose-job; de browsercontainer heeft geen Docker-socket. Chromium draait met `--no-sandbox` als niet-rootgebruiker in een container met `no-new-privileges` en zonder Linux-capabilities; gebruik deze functie uitsluitend in een vertrouwde lokale omgeving.

Bij een mislukte rendering toont `docker logs --tail 50 jdc-route-planner-render-route-maps-1` de fase en, indien beschikbaar, een netwerkfoutcode of HTTP-status, zonder de API-respons met routegegevens te loggen.

De browsertests gebruiken synthetische gegevens, lokale tegelstubs en tijdelijke opslag, zonder privégegevens of Docker-socket. Bouw de images en voer de tests vanuit de repository-root uit:

```powershell
docker build -t routeplanner-ui-selection-test -f apps\routeplanner-ui\Dockerfile .
docker build -t route-map-worker-test -f containers\render-route-maps\Dockerfile .
docker build -t route-map-browser-tests -f tests\Dockerfile.route-map-tests .
docker run --rm --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --mount "type=bind,source=$($PWD.Path)\tests,target=/tests,readonly" --entrypoint node route-map-browser-tests --test /tests/RouteMap.Ui.Tests.mjs
docker run --rm --read-only --tmpfs /tmp --tmpfs /jobs:uid=1654,gid=1654,mode=700 --tmpfs /output:uid=1654,gid=1654,mode=700 --cap-drop ALL --security-opt no-new-privileges --add-host routeplanner-ui:127.0.0.1 --add-host routeplanner-api:127.0.0.1 --mount "type=bind,source=$($PWD.Path)\tests,target=/tests,readonly" --entrypoint node route-map-browser-tests --test /tests/RouteMap.Worker.Tests.mjs
```

De afzonderlijke TLS-integratietest `tests/compose.https-tests.yaml` gebruikt dezelfde Traefik-routerconfiguratie, synthetische certificaten en een eigen Compose-project zonder hostpoorten of privédatamounts. Genereer eerst een aparte synthetische certificaatset in een tijdelijke map en stel `DEV_CERTIFICATES_DIR` op die map in; koppel nooit de echte certificaten aan deze test. Valideer vervolgens met `docker compose -p routeplanner-https-test -f tests/compose.https-tests.yaml config --quiet` en voer de test uit met `docker compose -p routeplanner-https-test -f tests/compose.https-tests.yaml up --abort-on-container-exit --exit-code-from test`. Verwijder daarna uitsluitend die teststack met `docker compose -p routeplanner-https-test -f tests/compose.https-tests.yaml down`.

Voor de aanvullende HTTPS-browsertest in `tests/RouteMap.Ui.Tests.mjs` mount je alleen het synthetische UI-certificaat en de bijbehorende sleutel read-only naar `/test-certs`, stel je `UI_TEST_CERT_DIR=/test-certs` in en voeg je `--add-host routing.localtest.me:127.0.0.1` toe aan de browser-testcontainer. Deze browsertest negeert de synthetische certificaatwaarschuwing; de aparte TLS-integratietest controleert de certificaatketen en hostnamen.

Na een actuele routeberekening en **Render route kaarten** start **Maak chauffeur-PDF's** de `driver-pdf`-service. Deze leest de invoer via de interne API en de kaarten uit de uitvoermap. De PDF's staan onder `OUTPUT_DATA_DIR/<sleutel>/driver-pdf/`, standaard buiten de repository; iedere chauffeur krijgt een PDF met een overzicht van het totaal aantal pakketten, adressen, geschatte afstand en geschatte tijd, gevolgd door de eigen routekaart met OpenStreetMap-attributie, de navigatielinks en leveringen in stopvolgorde. De afstand is afgerond op 0,1 km; de geschatte tijd omvat rijtijd, levertijd en herlaadtijd en is naar boven afgerond op hele minuten. De worker controleert de kaartbestanden en hun bijbehorende planningsgegevens: ontbreken ze of zijn ze verouderd, render de routekaarten dan opnieuw. Ook kaarten van vóór deze wijziging moeten opnieuw worden gerenderd. Bij een fout blijven de vorige PDF's behouden; een geslaagde nieuwe generatie vervangt de bestaande PDF-map van die versie. Elke levering toont links het stopnummer, de naam, het adres en knoppen voor Google Maps en Apple Maps; rechts staan het aantal pakketten, bellen en het veld `Opmerking`. Het afzonderlijke veld `opmerking` staat niet in de PDF. Tijdens PDF-generatie worden geen kaarttegels, OSM-data of routegeometrie opgevraagd. De knoppen gebruiken HTTPS-richtingslinks die op een gsm de bijbehorende kaartapp kunnen openen; het gebruik ervan deelt de bestemmingscoördinaten mogelijk met de gekozen aanbieder. De uitvoer bevat persoonsgegevens en moet worden beveiligd.

Bovenaan elke PDF staan opeenvolgende Google Maps-deellinks voor de volledige chauffeursroute, inclusief terugkeer naar het depot tussen ritten en na de laatste rit. Elk deel eindigt waar het volgende begint en bevat maximaal drie tussenstops. Google Maps kan een routevoorbeeld tonen in plaats van navigatie te starten; sommige producten ondersteunen geen tussenstops. De PDF-lezer en het toestel bepalen of een link in een nieuw venster, tabblad of een kaartapp opent; de PDF kan dat niet afdwingen. Google kiest zelf de wegen, zodat de route kan afwijken van Valhalla. Bij het openen worden de coördinaten uit de gekozen link met Google gedeeld.

De worker controleert vóór publicatie of de invoer en routes nog actueel zijn. Als de planning nadien wijzigt, maak de PDF's opnieuw; eerdere generaties worden niet automatisch verwijderd en kunnen nog kaarten bevatten. Volg de voortgang per chauffeur zonder adressen of coördinaten in de logs:

```powershell
docker compose -f compose.yaml logs -f driver-pdf
```

Na een wijziging aan de worker-image moet die opnieuw worden gebouwd en moet de service opnieuw worden aangemaakt. Wacht tot een lopende generatie klaar is, omdat herstarten die onderbreekt. De service gebruikt Ubuntu 24.04 voor ReportLab: ondersteuning van de native afhankelijkheden op de gedeelde Alpine-base is niet geverifieerd.

Na het ophalen van een route stopt de automatische verversing van de routestatus en het resultaat. Een nieuwe routeberekening start die opnieuw. Wijzigingen aan instellingen of startlocatie en het starten van een matrixberekening in deze GUI maken het getoonde resultaat direct verouderd; wijzigingen elders worden pas na herladen of een nieuwe berekening opgemerkt.

Na een wijziging van Valhalla-tegels of -configuratie moet de matrix opnieuw worden berekend; de huidige statuscontrole herkent zulke wijzigingen nog niet automatisch. De geïsoleerde workertest `tests/MatrixWorker.Tests.mjs` gebruikt een synthetische Valhalla- en API-stub. Bouw de API-image en vervolgens `tests/Dockerfile.broker-tests`; voer de test met Node in die testimage uit, zonder privémappen of Docker-socket te koppelen.

De geometriecontainer gebruikt Ubuntu 24.04 met PowerShell 7.7.0 (glibc-build, checksum-gecontroleerd) en `osmium-tool`, omdat de gewenste Osmium-binary niet als `osmium-tool`-pakket in de bestaande Alpine 3.24-pakketindex beschikbaar is. De aparte PowerShell-entrypoint (`containers/extract-osm-geometry/entrypoint.ps1`) verwerkt alleen de geselecteerde kandidaatobjecten; elke Osmium-aanroep met argumenten, uitvoer en exitcode wordt naar het containerlog geschreven. De PBF wordt gelezen maar niet aangepast. De Osmium-extractie kan bij veel of complexe relaties tijdelijk ruimte in `/tmp` nodig hebben. De synthetische Pester-test `tests/ExtractOsmGeometry.Tests.ps1` gebruikt een zelfgemaakte PBF en vereist geen privégegevens; voer hem uit in de geometrie-image met Pester 5 (`docker run --rm --entrypoint pwsh -v <tests>:/tests:ro -v <Pester-map>:/modules/Pester:ro <image> -Command "Import-Module /modules/Pester/Pester.psd1; Invoke-Pester /tests/ExtractOsmGeometry.Tests.ps1"`).

De reviewwebsite gebruikt Angular 21 en Node.js 26.13.1. Open de repository in de `.devcontainer`; npm-installatie en Angular-ontwikkeling draaien daar, niet op de host. De API target .NET 11. De officiële .NET 11-images zijn voor deze runtime niet als Alpine-tags gepubliceerd; daarom gebruikt de API de gepinde `11.0.100-resolute-amd64` SDK- en `11.0.0-resolute-amd64` runtime-images.

De rijvolgorde binnen iedere bestaande `rit`-groep geldt als de stopvolgorde voor de baseline, omdat de CSV geen aparte stopvolgordekolom bevat. Beide plannen moeten met dezelfde Valhalla-versie, tegels, costing-profiel en regels voor start- en eindpunten worden doorgerekend. Zo is het verschil in totale kilometers vergelijkbaar.

```mermaid
flowchart TD
	subgraph DataPrep["Eenmalig of periodiek: routeringsdata"]
		S0["Host start ./scripts/setup.ps1"] --> B0["Valideer de hoofdstack; build alle images en pull Traefik"]
		B0 --> B0b["Build FetchOsm- en UpdateGeocodeDatabase-images in compose.setup.yaml"]
		B0 --> E8["Container controleert of OSM-extract bestaat en toont de datum"]
		S1["Host start ./scripts/fetchOsm.ps1"] --> A["Setup-stack voert fetch uit met vooraf gebouwd image"]
		A --> B1["OSM-container downloadt extract"]
		B1 --> B["Container bouwt en beheert Valhalla-tegels"]
		S2["Host start ./scripts/updateGeocodeDatabase.ps1"] --> C2["Setup-stack voert updater uit; runtime-Photon wordt beheerd in compose.yaml"]
		C2 --> D2["Download Photon Europa-dump en controleer checksum"]
		D2 --> E2["Importeer alleen BE naar stagingdatabase; wissel na succes"]
		E8 --> E9{"OSM-extract bestaat?"}
		E9 -- "Nee" --> S1
		E9 -- "Ja" --> E10{"Nieuwste extract downloaden?"}
		E10 -- "Ja" --> S1
		E10 -- "Nee" --> E3["Container controleert of de Photon-index bestaat en toont de datum"]
		B --> E3
		E3 --> E4{"Index bestaat?"}
		E4 -- "Nee" --> C2
		E4 -- "Ja" --> E5{"Bijwerken?"}
		E5 -- "Ja" --> C2
		E5 -- "Nee" --> E6["Behoud bestaande index"]
		E2 --> S4["Host start ./scripts/start.ps1"]
		E6 --> S4
		S4 --> S5["Start Photon, web, API en Traefik zonder build of health-wait"]
		S5 -. "na gebruik" .-> S6["Host start ./scripts/stop.ps1 of ./scripts/cleanup.ps1"]
		S6 --> S7["Stop containers of verwijder containers/netwerken; behoud volumes en data"]
	end

	subgraph Planning["Per planningsrun"]
		V["Gebruiker kiest een versie of klikt op Voeg nieuwe routeplanning toe"] --> VV{"Nieuwe versie?"}
		VV -- Ja --> U["Browser leest nieuwe bron-CSV lokaal, toont preview en zet gekozen kolommen om"]
		VV -- Nee --> B1a
		U --> U1["API bewaart nieuwe CSV met unieke UTC-versiesleutel"]
		U1 --> B1a["Gebruiker start adrescontrole vanuit de wizard"]
		B1a --> B1b["API controleert Photon; interne broker start voorbereide container"]
		B1b --> F
		S["Host start een dunne planner-launcher"] --> C1["Launcher voert docker compose up uit"]
		C1 --> C["PowerShell-plannercontainer leest adressen, chauffeurs en aantallen in"]
		C --> D["Invoer en aantallen valideren in container"]
		D --> E{"Adressen al coördinaten?"}
		E -- Nee --> F["Adrescontrolecontainer verwerkt gekozen versie via Photon"]
		E -- Ja --> G["Locaties vaststellen"]
		F --> GEO["Aparte PowerShell-container haalt kandidaatobjecten uit lokale OSM-PBF"]
		GEO --> GEO2["Bewaar versiegebonden GeoJSON en ontbrekende objecten"]
		GEO2 --> G
		G --> R["API meldt taakstatus; gebruiker beoordeelt Photon-resultaten op routing.localtest.me"]
		R --> R2["Review API bewaart review per versiesleutel buiten de repository"]
		R2 --> R3["OpenLayers toont bevestigde locaties en lokale contouren op OSM-kaart"]
		R3 --> H
		H --> I["Plannercontainer start benodigde services en controleert gereedheid"]
		I --> J["Valhalla-container berekent afstanden van bestaande ritten per rit-kolom"]
		I --> K["Valhalla-container levert kosten voor de optimalisatie"]
		K --> L["Plannercontainer plant ritten: iedere chauffeur werk en totale km minimaal"]
		L --> N["Valhalla-container maakt berekende routes; plannercontainer valideert plan"]
		N --> O["PDF-worker maakt per chauffeur een adressenlijst in stopvolgorde"]
		J --> P["Plannercontainer maakt vergelijkingsrapport: beide kaarten, km per route, totalen en verschil"]
		N --> P
		O --> P
		P --> M["Plannercontainer rapporteert resultaat en stopt alleen gestarte services"]
	end

	B -. "beschikbare tegels" .-> H
	E2 -. "actieve Belgische Photon-index" .-> F
	B1 -. "lokale OSM-PBF" .-> GEO
	S5 -. "Photon bereikbaar op photon.localtest.me" .-> F
```
