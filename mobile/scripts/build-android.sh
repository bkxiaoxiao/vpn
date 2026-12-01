#!/usr/bin/env bash
set -euo pipefail
mobile_root="$(cd "$(dirname "$0")/.." && pwd)"
: "${JAVA_HOME:?Set JAVA_HOME to JDK 17}"
if [ ! -f "$mobile_root/android/app/libs/libbox.aar" ]; then bash "$mobile_root/scripts/build-core.sh" android; fi
cd "$mobile_root/android"
mkdir -p build dist
if [ ! -f build/test-signing.keystore ]; then
 "$JAVA_HOME/bin/keytool" -genkeypair -keystore build/test-signing.keystore -storepass android -keypass android -alias androiddebugkey -dname 'CN=Relay Installation Test' -keyalg RSA -keysize 2048 -validity 3650 -noprompt
fi
"${RELAY_GRADLE:-gradle}" --no-daemon :app:assembleInstallationTest :app:lintInstallationTest :app:assembleDebug :app:assembleDebugAndroidTest
cp app/build/outputs/apk/installationTest/app-installationTest.apk dist/Relay-Android-0.1.0-test.apk
echo "$mobile_root/android/dist/Relay-Android-0.1.0-test.apk"
