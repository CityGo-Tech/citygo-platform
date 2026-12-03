#!/usr/bin/env bash
# Runs offline in the Android build image. This verifier never receives the keystore.
set -euo pipefail

readonly build_tools=/sdk/build-tools/35.0.0
readonly certificate=768ba694595d961b06ceec0c18c1498b92bcd4deb1e573206098765e51700bb8
readonly package=tech.citygo.platform
phase=$1
expected_version=$2
expected_code=$3

fail() { printf '%s\n' "$*" >&2; exit 1; }

inspect_apk() {
    local apk=$1
    local output=$2
    "$build_tools/aapt" dump badging "$apk" > "$output"
    grep -q "^package: name='$package' " "$output" || fail "Unexpected Android package"
    grep -Fxq "native-code: 'arm64-v8a'" "$output" || fail "Expected an arm64-v8a APK"
    if grep -Fq 'application-debuggable' "$output"; then fail "APK is debuggable"; fi
}

verify_certificate() {
    local apk=$1
    local proof=$2
    "$build_tools/apksigner" verify --verbose --print-certs "$apk" > "$proof"
    local signers
    signers=$(sed -n 's/^Signer #[0-9][0-9]* certificate SHA-256 digest: //p' "$proof")
    [[ "$signers" == "$certificate" ]] || fail "APK signer differs from CityGo 0.2.4"
    grep -Fqx 'Verified using v2 scheme (APK Signature Scheme v2): true' "$proof"
    grep -Fqx 'Verified using v3 scheme (APK Signature Scheme v3): true' "$proof"
}

check_update() {
    local apk=$1
    inspect_apk /previous.apk /tmp/previous.info
    inspect_apk "$apk" /tmp/update.info
    local previous_code candidate_code candidate_version
    previous_code=$(sed -n "s/^package: .*versionCode='\([0-9]*\)'.*/\1/p" /tmp/previous.info)
    candidate_code=$(sed -n "s/^package: .*versionCode='\([0-9]*\)'.*/\1/p" /tmp/update.info)
    candidate_version=$(sed -n "s/^package: .*versionName='\([^']*\)'.*/\1/p" /tmp/update.info)
    [[ "$previous_code" =~ ^[0-9]+$ && "$candidate_code" == "$expected_code" && "$candidate_version" == "$expected_version" ]] || fail "Unexpected APK version"
    (( candidate_code > previous_code )) || fail "versionCode must increase over the installed baseline"
    grep -Fxq "sdkVersion:'24'" /tmp/update.info || fail "Unexpected minimum SDK"
    grep -Fxq "targetSdkVersion:'36'" /tmp/update.info || fail "Unexpected target SDK"
    unzip -p "$apk" assets/index.android.bundle > /tmp/update.bundle
    grep -aFq 'citygo.session' /tmp/update.bundle || fail "CityGo session key missing in Android bundle"
    grep -aFq 'pilot.xn--c1ajazlh.xn--p1ai' /tmp/update.bundle || fail "Pilot host missing in Android bundle"
}

case "$phase" in
    prepare)
        unsigned_sha=$4
        printf '%s  %s\n' "$unsigned_sha" /candidate.apk | sha256sum --check --status || fail "Unsigned APK SHA-256 mismatch"
        if "$build_tools/apksigner" verify /candidate.apk >/dev/null 2>&1; then
            fail "Candidate already has a valid APK signature; supply the unsigned release"
        fi
        verify_certificate /previous.apk /tmp/previous.cert
        check_update /candidate.apk
        "$build_tools/zipalign" -P 16 -f 4 /candidate.apk /out/aligned.apk
        ;;
    verify)
        check_update /candidate.apk
        verify_certificate /candidate.apk /tmp/candidate.cert
        "$build_tools/zipalign" -P 16 -c 4 /candidate.apk
        sha256sum /candidate.apk
        printf 'Verified %s %s (%s), arm64-v8a, release signer %s\n' "$package" "$expected_version" "$expected_code" "$certificate"
        ;;
    *) fail "Unknown check" ;;
esac
