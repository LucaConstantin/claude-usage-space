# Generates the macOS app icon (assets/icon.icns + assets/icon-mac.png)
# and the menu bar template icons (assets/trayTemplate.png, @2x).
# Run: python3 scripts/gen-mac-icons.py   (needs Pillow + iconutil)
import math, os, shutil, subprocess, tempfile
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.join(os.path.dirname(__file__), '..', 'assets')

def sparkle(size, cx, cy, r, waist, fill, draw):
    """4-point sparkle: an astroid (concave sides, sharp tips), slightly fattened by `waist`."""
    pts = []
    for i in range(720):
        a = i / 720 * 2 * math.pi
        c, s = math.cos(a), math.sin(a)
        x = r * c * abs(c) ** 2 + waist * c
        y = r * s * abs(s) ** 2 + waist * s
        pts.append((cx + x, cy + y))
    draw.polygon(pts, fill=fill)

def app_icon(S=1024):
    ss = 2; W = S * ss
    img = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    # Apple grid: 824px body inside 1024, corner radius ~185
    inset = int(100 * W / 1024); body = W - 2 * inset; rad = int(185 * W / 1024)
    mask = Image.new('L', (W, W), 0)
    ImageDraw.Draw(mask).rounded_rectangle([inset, inset, inset + body, inset + body], rad, fill=255)

    bg = Image.new('RGBA', (W, W))
    px = bg.load()
    for y in range(W):
        t = y / W
        c = (int(18 + 10 * (1 - t)), int(8 + 4 * (1 - t)), int(38 + 26 * (1 - t)), 255)
        for x in range(W): px[x, y] = c
    d = ImageDraw.Draw(bg)
    # stars
    import random; random.seed(7)
    for _ in range(140):
        x, y = random.randint(0, W), random.randint(0, W); s = random.choice([1, 1, 2, 3]) * ss
        a = random.randint(90, 230); d.ellipse([x, y, x + s, y + s], fill=(255, 255, 255, a))
    # planet glow
    cx, cy, pr = W * 0.5, W * 0.56, W * 0.25
    glow = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse([cx - pr * 1.35, cy - pr * 1.35, cx + pr * 1.35, cy + pr * 1.35], fill=(150, 80, 255, 150))
    bg = Image.alpha_composite(bg, glow.filter(ImageFilter.GaussianBlur(W * 0.06)))
    # planet body with lit gradient
    planet = Image.new('RGBA', (W, W), (0, 0, 0, 0)); pp = planet.load()
    lx, ly = cx - pr * 0.45, cy - pr * 0.5
    for y in range(int(cy - pr), int(cy + pr) + 1):
        for x in range(int(cx - pr), int(cx + pr) + 1):
            if (x - cx) ** 2 + (y - cy) ** 2 <= pr * pr:
                dl = math.hypot(x - lx, y - ly) / (pr * 1.9)
                f = max(0, 1 - dl)
                band = 0.08 * math.sin((y - cy) / pr * 9 + (x - cx) / pr * 1.5)
                r = int(60 + 170 * f + 40 * band); g = int(20 + 90 * f + 20 * band); b = int(120 + 135 * f)
                pp[x, y] = (min(r, 255), min(max(g, 0), 255), min(b, 255), 255)
    bg = Image.alpha_composite(bg, planet)
    # ring
    ring = Image.new('RGBA', (W, W), (0, 0, 0, 0)); rd = ImageDraw.Draw(ring)
    rw, rh = pr * 1.55, pr * 0.38
    rd.ellipse([cx - rw, cy - rh, cx + rw, cy + rh], outline=(220, 190, 255, 230), width=int(W * 0.018))
    ring = ring.rotate(-14, center=(cx, cy), resample=Image.BICUBIC)
    # hide the ring's back half behind the planet
    back = Image.new('L', (W, W), 255)
    ImageDraw.Draw(back).ellipse([cx - pr, cy - pr, cx + pr, cy + pr], fill=0)
    front = Image.new('L', (W, W), 0)
    ImageDraw.Draw(front).rectangle([0, cy, W, W], fill=255)
    front = front.rotate(-14, center=(cx, cy))
    from PIL import ImageChops
    keep = ImageChops.lighter(back, front)
    ring.putalpha(ImageChops.multiply(ring.getchannel('A'), keep))
    bg = Image.alpha_composite(bg, ring)
    # sparkle (the app's signature) top-right
    sp = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    sparkle(W, W * 0.71, W * 0.28, W * 0.12, W * 0.012, (255, 255, 255, 255), ImageDraw.Draw(sp))
    spg = sp.filter(ImageFilter.GaussianBlur(W * 0.02))
    bg = Image.alpha_composite(bg, spg); bg = Image.alpha_composite(bg, sp)
    # subtle top highlight
    hl = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    ImageDraw.Draw(hl).rounded_rectangle([inset, inset, inset + body, inset + body], rad, outline=(255, 255, 255, 40), width=int(W * 0.004))
    bg = Image.alpha_composite(bg, hl)

    img.paste(bg, (0, 0), mask)
    # drop shadow
    sh = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    ImageDraw.Draw(sh).rounded_rectangle([inset, inset + W * 0.012, inset + body, inset + body + W * 0.012], rad, fill=(0, 0, 0, 110))
    sh = sh.filter(ImageFilter.GaussianBlur(W * 0.012))
    out = Image.alpha_composite(sh, img)
    return out.resize((S, S), Image.LANCZOS)

def tray_icon(px):
    ss = 8; W = px * ss
    img = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    sparkle(W, W / 2, W / 2, W * 0.44, W * 0.05, (0, 0, 0, 255), ImageDraw.Draw(img))
    return img.resize((px, px), Image.LANCZOS)

icon = app_icon()
icon.save(os.path.join(ROOT, 'icon-mac.png'))
tray_icon(18).save(os.path.join(ROOT, 'trayTemplate.png'))
tray_icon(36).save(os.path.join(ROOT, 'trayTemplate@2x.png'))

tmp = tempfile.mkdtemp(); iset = os.path.join(tmp, 'icon.iconset'); os.mkdir(iset)
for s in [16, 32, 128, 256, 512]:
    icon.resize((s, s), Image.LANCZOS).save(os.path.join(iset, f'icon_{s}x{s}.png'))
    icon.resize((s * 2, s * 2), Image.LANCZOS).save(os.path.join(iset, f'icon_{s}x{s}@2x.png'))
subprocess.check_call(['iconutil', '-c', 'icns', iset, '-o', os.path.join(ROOT, 'icon.icns')])
shutil.rmtree(tmp)
print('ok')
