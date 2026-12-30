#!/bin/bash
# Builds "Owl Camera.app" into build/. Needs Node.js and Apple's command line tools.
set -euo pipefail
cd "$(dirname "$0")/.."
APP="${OUT:-build}/Owl Camera.app"
NODE="$(command -v node)" || { echo "Install Node.js first: https://nodejs.org"; exit 1; }
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp -R server.mjs index.html src "$APP/Contents/Resources/"
swiftc -O -swift-version 5 ${SWIFT_FLAGS:-} mac/main.swift -o "$APP/Contents/MacOS/Owl Camera"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Owl Camera</string>
<key>CFBundleIdentifier</key><string>local.owl-camera</string>
<key>CFBundleExecutable</key><string>Owl Camera</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>13.3</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSLocalNetworkUsageDescription</key><string>Owl Camera connects to your video recorder on this network.</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>OwlNodePath</key><string>$NODE</string>
</dict></plist>
PLIST
codesign --force --sign - "$APP"
echo "Built $APP"
