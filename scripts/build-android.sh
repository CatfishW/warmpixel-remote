#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
scripts/prepare-web.sh
scripts/build-android-runtime.sh
scripts/build-android-host.sh
assets=apps/android/app/src/main/assets/web
rm -rf "$assets"
mkdir -p "$(dirname "$assets")"
cp -R web/dist "$assets"
v=$(cat VERSION)
IFS=. read -r major minor patch <<< "$v"
export WPR_VERSION_NAME=$v WPR_VERSION_CODE=$((major*10000+minor*100+patch))
if [[ -f deploy/.keys/android.env && -z ${WPR_KEYSTORE:-} ]]; then
  set -a
  source deploy/.keys/android.env
  set +a
  export WPR_KEYSTORE="$root/deploy/.keys/android-release.jks"
fi
variant=${ANDROID_VARIANT:-Release}
if [[ $variant == Release ]]; then : "${WPR_KEYSTORE:?The release APK requires its original signing key}"; fi
(cd apps/android && ./gradlew "assemble$variant" --console=plain)
mkdir -p dist/android
flavor=$(echo "$variant" | tr '[:upper:]' '[:lower:]')
cp "apps/android/app/build/outputs/apk/$flavor/app-$flavor.apk" "dist/android/WarmpixelRemote-$v-$flavor.apk"
