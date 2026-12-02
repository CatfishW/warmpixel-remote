#!/usr/bin/env bash
# Submit the signed release from build-macos-app.sh using Xcode's Apple account.
set -euo pipefail
cd "$(dirname "$0")/.."
v=$(cat VERSION)
app="dist/macos/Warmpixel Remote.app"
work=$(mktemp -d "$PWD/dist/mac-notarize-XXXXXX")
python3 - "$app" "$work" <<'PY'
import datetime, pathlib, plistlib, subprocess, sys
app, work = map(pathlib.Path, sys.argv[1:])
details = subprocess.run(["codesign", "-dvvv", str(app)], capture_output=True, check=True, text=True).stderr.splitlines()
team = next(s.split("=", 1)[1] for s in details if s.startswith("TeamIdentifier="))
identity = next(s.split("=", 1)[1] for s in details if s.startswith("Authority=Developer ID Application:"))
source = plistlib.loads((app / "Contents/Info.plist").read_bytes())
archive = work / "Remote.xcarchive"
target = archive / "Products/Applications" / app.name
target.parent.mkdir(parents=True)
subprocess.run(["ditto", str(app), str(target)], check=True)
properties = {k: source[k] for k in ("CFBundleIdentifier", "CFBundleShortVersionString", "CFBundleVersion")}
properties.update(ApplicationPath="Applications/" + app.name, Architectures=["arm64"], SigningIdentity=identity, Team=team)
date = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
(archive / "Info.plist").write_bytes(plistlib.dumps(dict(ArchiveVersion=2, CreationDate=date, Name="Warmpixel Remote", SchemeName="Warmpixel Remote", ApplicationProperties=properties)))
(work / "Export.plist").write_bytes(plistlib.dumps(dict(method="developer-id", destination="upload", signingStyle="automatic", teamID=team)))
PY
xcodebuild -exportArchive -archivePath "$work/Remote.xcarchive" -exportOptionsPlist "$work/Export.plist" -allowProvisioningUpdates
for retry in $(seq 1 40); do
  if xcodebuild -exportNotarizedApp -archivePath "$work/Remote.xcarchive" -exportPath "$work/accepted"; then break; fi
  sleep 30
done
verified="$work/accepted/Warmpixel Remote.app"
xcrun stapler validate "$verified"
spctl -a -t execute "$verified"
ditto -c -k --keepParent "$verified" "dist/macos/Warmpixel-Remote-$v-macos-arm64-notarized.zip"
