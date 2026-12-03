#!/usr/bin/env bash
# Run in a fresh source checkout or an extracted Git archive. Signing is a separate step.
set -euo pipefail

if [[ $# != 1 || $1 != /* || -e $1 ]]; then
  echo 'Usage: bash scripts/android-rustore-build.sh /absolute/path/to/new-unsigned.apk' >&2
  exit 2
fi
output=$1
cd "$(dirname "$0")/.."
if [[ -e apps/mobile/android ]]; then
  echo 'Use a fresh source directory. Android prebuild would reuse a native project.' >&2
  exit 2
fi
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK directory}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1 CI=1
export EXPO_PUBLIC_API_URL=https://pilot.xn--c1ajazlh.xn--p1ai/api
export EXPO_PUBLIC_WEB_URL=https://pilot.xn--c1ajazlh.xn--p1ai
export TZ=UTC LC_ALL=C.UTF-8
export NODE_ENV=production
# Install workspace dev tools even though the resulting JS bundle uses production settings.
pnpm install --frozen-lockfile --prod=false
pnpm --filter '@citygo/mobile^...' build
pnpm --filter @citygo/mobile typecheck
pnpm --filter @citygo/mobile lint
pnpm --filter @citygo/mobile test
# This template is part of the Expo tarball verified by the workspace lockfile.
template=$(cd apps/mobile && node -p "require.resolve('expo/template.tgz')")
pnpm --filter @citygo/mobile exec expo prebuild --platform android --no-install --template "$template"

cd apps/mobile/android
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const gradleFile = "app/build.gradle";
const gradle = readFileSync(gradleFile, "utf8");
const releaseSigner = /(^\s*release \{\n(?:\s*\/\/[^\n]*\n)*\s*signingConfig )signingConfigs\.debug\b/gm;
assert.equal([...gradle.matchAll(releaseSigner)].length, 1, "Review the Expo release signing template");
writeFileSync(gradleFile, gradle.replace(releaseSigner, "$1null"));

const wrapperFile = "gradle/wrapper/gradle-wrapper.properties";
const wrapper = readFileSync(wrapperFile, "utf8");
const expectedUrl = "https\\://services.gradle.org/distributions/gradle-9.3.1-bin.zip";
const digest = "b266d5ff6b90eada6dc3b20cb090e3731302e553a27c5d3e4df1f0d76beaff06";
assert.deepEqual(wrapper.match(/^distributionUrl=.*$/gm), [`distributionUrl=${expectedUrl}`]);
const sums = wrapper.match(/^distributionSha256Sum=.*$/gm);
if (sums) {
  assert.deepEqual(sums, [`distributionSha256Sum=${digest}`]);
} else {
  writeFileSync(wrapperFile, `${wrapper.trimEnd()}\ndistributionSha256Sum=${digest}\n`);
}
JS

./gradlew --no-daemon --max-workers=2 --console=plain \
  '-Dorg.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g -Dfile.encoding=UTF-8' \
  -PreactNativeArchitectures=arm64-v8a \
  :app:testReleaseUnitTest :app:lintRelease :app:assembleRelease
apk=app/build/outputs/apk/release/app-release-unsigned.apk
test -s "$apk"
mkdir -p "$(dirname "$output")"
cp -- "$apk" "$output"
sha256sum "$output"
