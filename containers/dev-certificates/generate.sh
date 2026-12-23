#!/bin/sh
set -eu
umask 077

openssl=/opt/openssl/bin/openssl
output=/certificates/route-planner-dev
lock=/certificates/.route-planner-dev.lock
stage=
checkdir=

if ! mkdir "$lock"; then
    echo "Certificate generation is already running or a stale lock exists: $lock" >&2
    exit 1
fi
cleanup() {
    if [ -n "$stage" ] && [ -d "$stage" ]; then
        rm -rf -- "$stage"
    fi
    if [ -n "$checkdir" ] && [ -d "$checkdir" ]; then
        rm -rf -- "$checkdir"
    fi
    rmdir "$lock"
}
trap cleanup EXIT

if [ -e "$output" ] || [ -L "$output" ]; then
    if [ ! -d "$output" ] || [ -L "$output" ]; then
        echo "Existing certificate path is not a directory: $output" >&2
        exit 1
    fi
    for file in root-ca.crt root-ca.key routing.localtest.me.crt routing.localtest.me.key \
        routing-api.localtest.me.crt routing-api.localtest.me.key; do
        if [ ! -f "$output/$file" ] || [ -L "$output/$file" ]; then
            echo "Existing certificate set is incomplete or contains a symlink: $file" >&2
            exit 1
        fi
    done

    checkdir="$(mktemp -d /tmp/dev-cert-check.XXXXXXXX)"
    if ! "$openssl" x509 -in "$output/root-ca.crt" -out "$checkdir/root-ca.crt"; then
        echo "Existing DEV root certificate is invalid." >&2
        exit 1
    fi
    subject="$("$openssl" x509 -in "$checkdir/root-ca.crt" -noout -subject -nameopt RFC2253)"
    if [ "$subject" != 'subject=CN=Route Planner DEV Root CA' ]; then
        echo "Existing root certificate does not have the expected DEV subject." >&2
        exit 1
    fi
    if ! "$openssl" verify -x509_strict -check_ss_sig -CAfile "$checkdir/root-ca.crt" "$checkdir/root-ca.crt"; then
        echo "Existing DEV root certificate is invalid or expired." >&2
        exit 1
    fi
    for name in root-ca routing.localtest.me routing-api.localtest.me; do
        if [ "$name" != root-ca ] && ! "$openssl" verify -x509_strict -CAfile "$checkdir/root-ca.crt" \
            -purpose sslserver -verify_hostname "$name" "$output/$name.crt"; then
            echo "Existing server certificate is invalid or has the wrong hostname: $name" >&2
            exit 1
        fi
        if ! "$openssl" x509 -in "$output/$name.crt" -pubkey -noout > "$checkdir/certificate.pub" ||
            ! "$openssl" pkey -in "$output/$name.key" -passin pass: -pubout -out "$checkdir/private.pub" ||
            ! cmp -s "$checkdir/certificate.pub" "$checkdir/private.pub"; then
            echo "Existing certificate and private key do not match: $name" >&2
            exit 1
        fi
    done
    echo "Existing DEV certificates verified and retained in $output."
    exit 0
fi

stage="$(mktemp -d /certificates/.route-planner-dev.XXXXXXXX)"
"$openssl" req -x509 -newkey rsa:3072 -noenc -sha256 -days 1825 \
    -keyout "$stage/root-ca.key" -out "$stage/root-ca.crt" \
    -subj '/CN=Route Planner DEV Root CA' \
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
    -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -addext 'subjectKeyIdentifier=hash'

for name in routing.localtest.me routing-api.localtest.me; do
    "$openssl" req -new -newkey rsa:2048 -noenc -sha256 \
        -keyout "$stage/$name.key" -out "$stage/$name.csr" -subj "/CN=$name"
    cat > "$stage/extensions.cnf" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:$name
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
EOF
    "$openssl" x509 -req -in "$stage/$name.csr" -CA "$stage/root-ca.crt" \
        -CAkey "$stage/root-ca.key" -CAcreateserial -out "$stage/$name.crt" \
        -days 365 -sha256 -extfile "$stage/extensions.cnf"
    "$openssl" verify -CAfile "$stage/root-ca.crt" -purpose sslserver \
        -verify_hostname "$name" "$stage/$name.crt"
    rm "$stage/$name.csr"
done
rm "$stage/extensions.cnf" "$stage/root-ca.srl"
mv "$stage" "$output"
stage=
echo "DEV certificates created in $output."
