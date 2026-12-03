"""Export platform icon sizes from the Warmpixel Remote master image."""
from pathlib import Path
from base64 import b64encode
from PIL import Image

root = Path(__file__).resolve().parents[1]
art = Image.open(root / "branding/remote-icon.png").convert("RGBA")
def icon(size, name, opaque=False):
    resized = art.resize((size, size), Image.Resampling.LANCZOS)
    if opaque:
        background = Image.new("RGB", resized.size, "#f3ead8")
        background.paste(resized, mask=resized.getchannel("A"))
        resized = background
    resized.save(root / name)
for size in (192, 512):
    icon(size, f"web/public/icon-{size}.png")
# Older installed web apps revalidate the original SVG icon URL.
web_icon = b64encode((root / "web/public/icon-192.png").read_bytes()).decode("ascii")
(root / "web/public/icon.svg").write_text(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">'
    f'<image width="192" height="192" href="data:image/png;base64,{web_icon}"/></svg>\n'
)
for density, size in zip(("mdpi","hdpi","xhdpi","xxhdpi","xxxhdpi"), (48,72,96,144,192)):
    icon(size, f"apps/android/app/src/main/res/mipmap-{density}/ic_launcher.png", True)
icon(1024,"apps/ios/WarmpixelRemote/Assets.xcassets/AppIcon.appiconset/icon-1024.png",True)
icon(256,"packaging/linux/icon.png")
art.save(root / "branding/remote.ico", sizes=[(s,s) for s in (16,24,32,48,64,128,256)])
art.save(root / "branding/remote.icns")
