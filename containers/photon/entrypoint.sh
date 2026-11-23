#!/usr/bin/env bash
set -Eeuo pipefail

mode="${1:-serve}"
photon_jar="${PHOTON_JAR:-/app/photon.jar}"

fail() {
    printf 'Photon container failed: %s\n' "$1" >&2
    exit 1
}

log() {
    printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

prepare_storage() {
    local data_root="${GEOCODER_DATA_ROOT:-}"
    [[ "$data_root" == '/geocoder' && -d "$data_root" ]] \
        || fail 'The geocoder data volume is not mounted at /geocoder.'

    local path
    for path in "$data_root/downloads" "$data_root/current"; do
        if [[ -L "$path" || ( -e "$path" && ! -d "$path" ) ]]; then
            fail "Expected a directory, not a symlink or file: $path"
        fi
    done

    chmod u+rwx "$data_root" && chown 10001:10001 "$data_root" \
        || fail "Could not prepare geocoder data directory '$data_root'."
    for path in "$data_root/downloads" "$data_root/current"; do
        if [[ -d "$path" ]]; then
            find "$path" -xdev -type d -exec chmod u+rwx {} + \
                && find "$path" -xdev -type f -exec chmod u+rw {} + \
                && find "$path" -xdev \( -type d -o -type f \) -exec chown 10001:10001 {} + \
                || fail "Could not prepare Photon storage in '$path'."
        fi
    done
    log 'Photon storage permissions prepared.'
}

update_database() {
    local data_root="${GEOCODER_DATA_ROOT:-}"
    [[ -n "$data_root" && -d "$data_root" ]] || fail 'The geocoder data volume is not mounted.'

    local dump_url='https://download1.graphhopper.com/public/europe/photon-dump-europe-1.0-latest.jsonl.zst'
    local dump_file_name="${dump_url##*/}"
    local download_dir="$data_root/downloads"
    local dump_path="$download_dir/$dump_file_name"
    local partial_path="$dump_path.partial"
    local current_path="$data_root/current"
    local backup_path="$data_root/previous-$(date -u +%Y%m%dT%H%M%SZ)"
    local staging_path=''
    local current_moved=0

    [[ -w "$data_root" && -x "$data_root" ]] \
        || fail "Geocoder data directory '$data_root' is not writable by the Photon user (UID 10001). Check GEOCODER_DATA_DIR permissions; see README."
    mkdir -p "$download_dir" \
        || fail "Could not create the Photon downloads directory '$download_dir'. Check GEOCODER_DATA_DIR permissions."
    [[ -w "$download_dir" && -x "$download_dir" ]] \
        || fail "Photon downloads directory '$download_dir' is not writable by the Photon user (UID 10001). Check its permissions; see README."
    staging_path="$(mktemp -d "$data_root/staging.XXXXXX")" \
        || fail "Could not create a staging directory in '$data_root'. Check GEOCODER_DATA_DIR permissions and available space."

    cleanup() {
        if [[ -n "$staging_path" && -d "$staging_path" ]]; then
            rm -rf -- "$staging_path"
        fi
        if [[ -f "$partial_path" ]]; then
            rm -f -- "$partial_path"
        fi
    }
    trap cleanup EXIT

    local checksum_text expected_md5 actual_md5
    log 'Fetching the Photon dump checksum.'
    checksum_text="$(curl --fail --location --silent --show-error --max-time 60 "$dump_url.md5")" \
        || fail 'Could not download the Photon dump checksum.'
    expected_md5="$(printf '%s\n' "$checksum_text" | grep -Eo '[[:xdigit:]]{32}' | head -n 1 || true)"
    [[ -n "$expected_md5" ]] || fail 'The Photon dump checksum endpoint returned an invalid response.'

    if [[ -f "$dump_path" ]]; then
        log 'Validating the existing Photon dump checksum.'
        actual_md5="$(md5sum "$dump_path" | cut -d ' ' -f 1)"
        if [[ "${actual_md5,,}" != "${expected_md5,,}" ]]; then
            log 'Existing Photon dump checksum is invalid; removing the cached file.'
            rm -f -- "$dump_path"
        fi
    fi

    if [[ ! -f "$dump_path" ]]; then
        log "Downloading Photon Europe dump to $partial_path; curl percentage progress follows."
        curl --fail --location --show-error --progress-bar --retry 3 --output "$partial_path" "$dump_url" \
            || fail 'Could not download the Photon Europe dump.'
        log 'Download finished; verifying the Photon dump checksum.'
        actual_md5="$(md5sum "$partial_path" | cut -d ' ' -f 1)"
        if [[ "${actual_md5,,}" != "${expected_md5,,}" ]]; then
            rm -f -- "$partial_path"
            fail 'The downloaded Photon dump failed its MD5 integrity check.'
        fi
        mv -- "$partial_path" "$dump_path"
    else
        log 'Using the checksum-verified cached Photon dump.'
    fi

    local dump_size
    dump_size="$(stat -c '%s' "$dump_path")"
    log 'Importing Belgium-only records into a staging database; pv reports progress as the compressed dump is consumed by Photon.'
    (
        cd "$staging_path"
        pv --force --interval 5 --size "$dump_size" "$dump_path" \
            | zstd --decompress --stdout \
            | java -jar "$photon_jar" import -import-file - -country-codes BE
    ) || fail 'Photon Belgium database import failed.'

    log 'Photon import process finished; validating the staging database.'
    local staged_database="$staging_path/photon_data"
    [[ -d "$staged_database" && -n "$(find "$staged_database" -mindepth 1 -maxdepth 1 -print -quit)" ]] \
        || fail 'Photon import finished without producing a database.'
    date -u +'%Y-%m-%dT%H:%M:%SZ' > "$staging_path/.updated-at" \
        || fail 'Could not record the Photon database update time.'

    if [[ -e "$current_path" ]]; then
        log 'Moving the current Photon database to its rollback location.'
        mv -- "$current_path" "$backup_path"
        current_moved=1
    fi

    if ! mv -- "$staging_path" "$current_path"; then
        if (( current_moved == 1 )) && [[ ! -e "$current_path" && -e "$backup_path" ]]; then
            mv -- "$backup_path" "$current_path"
        fi
        fail 'Could not activate the new Photon database; the previous database was restored.'
    fi

    staging_path=''
    trap - EXIT
    log 'Belgium-only Photon database activated successfully.'
    printf 'Photon database updated with Belgium-only data. Previous database, if any, remains available for rollback.\n'
}

inspect_database() {
    local data_root="${PHOTON_DATA_ROOT:-${GEOCODER_DATA_ROOT:-}}"
    [[ -n "$data_root" && -d "$data_root" ]] || fail 'The geocoder data volume is not mounted.'

    local database_path="$data_root/current/photon_data"
    if [[ ! -d "$database_path" ]] || [[ -z "$(find "$database_path" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
        printf 'DATABASE_MISSING\n'
        return
    fi

    local updated_at
    if [[ -s "$data_root/current/.updated-at" ]]; then
        IFS= read -r updated_at < "$data_root/current/.updated-at"
    else
        updated_at="$(date -u -r "$data_root/current" +'%Y-%m-%dT%H:%M:%SZ')" \
            || fail 'Could not determine the Photon database date.'
    fi
    printf 'DATABASE_PRESENT|%s\n' "$updated_at"
}

case "$mode" in
    prepare-storage)
        prepare_storage
        ;;
    serve)
        log 'Starting the Photon server.'
        data_root="${PHOTON_DATA_ROOT:-}"
        [[ -n "$data_root" ]] || fail 'PHOTON_DATA_ROOT is not configured.'
        [[ -d "$data_root/current/photon_data" ]] \
            || fail 'Photon database is not initialized. Run ./scripts/updateGeocodeDatabase.ps1 first.'
        cd "$data_root/current"
        exec java -jar "$photon_jar" serve -listen-ip 0.0.0.0 -listen-port 2322
        ;;
    update)
        update_database
        ;;
    inspect-database)
        inspect_database
        ;;
    *)
        fail "Unsupported mode '$mode'. Expected 'serve', 'update', 'inspect-database' or 'prepare-storage'."
        ;;
esac