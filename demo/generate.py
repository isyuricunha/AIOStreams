"""Regenerate the three silent, original shorts. Requires NumPy, Pillow and FFmpeg."""
import math
from pathlib import Path
import subprocess

import numpy as np
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent / "public" / "media"
W, H, FPS, SEC = 800, 450, 18, 9
X = np.linspace(0, 1, W)
Y = np.linspace(0, 1, H)[:, None]
GRAIN = np.random.default_rng(23).normal(0, 1.5, (H, W, 1))
TAU = 2 * math.pi


def gradient(top, bottom):
    return np.broadcast_to((1 - Y[..., None]) * np.array(top) + Y[..., None] * np.array(bottom), (H,W,3)).copy()


def sheet(pixels):
    return Image.fromarray(np.clip(pixels + GRAIN, 0, 255).astype("uint8"))


def ridge(draw, height, color):
    pts = [(0,H)] + list(zip(np.arange(W).tolist(), (height * H).astype(int).tolist())) + [(W,H)]
    draw.polygon(pts, fill=color)


def frame(title, fraction):
    t = fraction * TAU
    if title == "afterglow":
        p = gradient((45,34,65), (255,152,96))
        glow = np.exp(-3.5 * (((X - .62) / .55) ** 2 + ((Y - .50) / .73) ** 2))
        p += glow[..., None] * (67,38,15)
        img = sheet(p)
        d = ImageDraw.Draw(img)
        cx, cy, r = 519+12*math.sin(t), 205+8*math.cos(t), 57
        d.ellipse((cx-r, cy-r, cx+r, cy+r), fill=(255,220,151))
        for j,c in enumerate(["#d28e86","#bc7d7e","#995f75","#794f6b","#503e59","#322d42"]):
            edge = .50+j*.083+.078*np.sin(X*9+1.34*j+.12*math.sin(t))+.042*np.sin(X*21+2.5*j)+.011*np.sin(X*46+2*j+.09*math.cos(t))
            ridge(d,edge,c)
            for k in range(1,5):
                yy = (edge*H+k*3.5+1.4*np.sin(18*X+t+k)).astype(int)
                d.line(list(zip(np.arange(0,W,3).tolist(),yy[::3].tolist())),fill=["#df9c95","#c88a8c","#a96b82","#865b77","#5d4967","#403750"][j],width=1)
    elif title == "tide":
        img=sheet(gradient((14,49,65),(173,214,200)))
        d=ImageDraw.Draw(img)
        cx=226+12*math.cos(t);cy=149+6*math.sin(t);r=71
        d.ellipse((cx-r,cy-r,cx+r,cy+r),fill="#c7dcc4")
        for j in range(17):
            fall=j/16
            edge=.37+j*.042+.049*np.sin(9*X+j*.70+.4*math.sin(t))+.032*np.sin(18*X-j*.23+.3*math.cos(t))
            clr=tuple(int(a+(b-a)*fall) for a,b in zip((83,153,156),(15,43,65)))
            ridge(d,edge,clr)
            yy=(edge*H).astype(int)
            d.line(list(zip(range(0,W,2),yy[::2].tolist())),fill=tuple(min(255,n+38) for n in clr),width=2)
    else:
        img=sheet(gradient((25,29,64),(99,86,139)))
        d=ImageDraw.Draw(img)
        for k in range(140):
            xx=((k*107+73)%797); yy=((k*k*13+21*k+29)%340)
            lum=int(122+79*(.5+.5*math.sin(k+t)))
            d.point((xx,yy), fill=(lum,lum,min(255,lum+25)))
        cx=469+13*math.cos(t);cy=188+9*math.sin(t)
        for k in range(5):
            r=116-k*2
            d.arc((cx-r*1.8,cy-r*.48,cx+r*1.8,cy+r*.48),178,359,fill="#c3a0cf",width=1)
        d.ellipse((cx-71,cy-71,cx+71,cy+71),fill="#dda698")
        for k in range(18):
            b=math.radians(-83+k*9); yy=cy+69*math.sin(b); xx=69*math.cos(b)
            d.line((cx-xx,yy,cx+xx,yy),fill="#c48b94",width=1)
        for k in range(5):
            r=116-k*2
            d.arc((cx-r*1.8,cy-r*.48,cx+r*1.8,cy+r*.48),0,180,fill="#e6c0ca",width=1)
        for j,c in enumerate(("#64638b","#4a4974","#292d50")):
            edge=.75+j*.10+.073*np.sin(X*8+2*j+.06*math.sin(t))+.021*np.sin(X*24+3*j)
            ridge(d,edge,c)
    return img


def main():
    OUT.mkdir(exist_ok=True, parents=True)
    for name in ("afterglow","tide","meridian"):
        frame(name,0).save(OUT / f"{name}.webp", quality=87, method=6)
        cmd=["ffmpeg","-hide_banner","-loglevel","error","-y","-f","rawvideo","-pix_fmt","rgb24","-s",f"{W}x{H}","-r",str(FPS),"-i","-","-an","-c:v","libx264","-threads","2","-crf","23","-preset","medium","-pix_fmt","yuv420p","-profile:v","main","-movflags","+faststart",str(OUT/f"{name}.mp4")]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE) as proc:
            for i in range(FPS*SEC):
                proc.stdin.write(frame(name,i/(FPS*SEC)).tobytes())
            proc.stdin.close()
            if proc.wait() != 0:
                raise SystemExit("FFmpeg failed")
        print(name, "rendered", flush=True)


if __name__=="__main__":
    main()
