# Generates the built-in inbox stickers (512x512 static WebP, transparent, white sticker border).
import sys, os
from PIL import Image, ImageDraw, ImageFont, ImageFilter
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
S = 512
BOLD = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
INK = (40, 40, 48, 255)

def finish(img, name):
    # white sticker outline: dilate alpha
    a = img.split()[3]
    edge = a.filter(ImageFilter.MaxFilter(23))
    base = Image.new('RGBA', (S, S), (255, 255, 255, 0))
    white = Image.new('RGBA', (S, S), (255, 255, 255, 255))
    base.paste(white, (0, 0), edge)
    base.alpha_composite(img)
    base.save(os.path.join(out, name + '.webp'), 'WEBP', quality=82, method=6)

def smile():
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
    d.ellipse((56, 56, 456, 456), fill=(255, 200, 40, 255), outline=INK, width=14)
    d.ellipse((170, 170, 220, 245), fill=INK); d.ellipse((292, 170, 342, 245), fill=INK)
    d.arc((150, 200, 362, 390), 20, 160, fill=INK, width=18)
    finish(im, 'smile')

def heart():
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
    red = (232, 60, 80, 255)
    d.ellipse((70, 100, 266, 296), fill=red); d.ellipse((246, 100, 442, 296), fill=red)
    d.polygon([(82, 236), (430, 236), (256, 440)], fill=red)
    finish(im, 'heart')

def thumbs():
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
    y = (255, 200, 40, 255)
    d.rounded_rectangle((90, 250, 170, 440), 18, fill=(70, 130, 220, 255), outline=INK, width=10)
    d.rounded_rectangle((210, 70, 300, 300), 45, fill=y, outline=INK, width=12)
    d.rounded_rectangle((170, 230, 420, 440), 50, fill=y, outline=INK, width=12)
    for yy in (290, 340, 390):
        d.line((300, yy, 410, yy), fill=INK, width=8)
    finish(im, 'thumbs-up')

def badge(name, text, color, size):
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
    d.rounded_rectangle((36, 150, 476, 362), 60, fill=color, outline=INK, width=12)
    f = ImageFont.truetype(BOLD, size)
    w = d.textlength(text, font=f)
    d.text(((S - w) / 2, 256 - size * 0.62), text, font=f, fill=(255, 255, 255, 255))
    finish(im, name)

def check():
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
    d.ellipse((56, 56, 456, 456), fill=(37, 180, 100, 255), outline=INK, width=14)
    d.line([(150, 262), (225, 340), (365, 180)], fill=(255, 255, 255, 255), width=46, joint='curve')
    finish(im, 'done')

smile(); heart(); thumbs(); check()
badge('thank-you', 'Thank you!', (120, 80, 220, 255), 60)
