#!/usr/bin/env bash
set -euo pipefail
mobile_root="$(cd "$(dirname "$0")/.." && pwd)"
if [ ! -d "$mobile_root/ios/Frameworks/Libbox.xcframework" ]; then bash "$mobile_root/scripts/build-core.sh" ios; fi
cd "$mobile_root/ios"
python3 scripts/generate-project.py
xcodebuild -project Relay.xcodeproj -scheme Relay -configuration Release -sdk iphoneos -destination 'generic/platform=iOS' -derivedDataPath build/device CODE_SIGNING_ALLOWED=NO build
mkdir -p dist/Payload
ditto build/device/Build/Products/Release-iphoneos/Relay.app dist/Payload/Relay.app
(cd dist && /usr/bin/zip -qry Relay-iOS-0.1.0-UNSIGNED.ipa Payload)
echo "$mobile_root/ios/dist/Relay-iOS-0.1.0-UNSIGNED.ipa (requires Apple signing before installation)"
