"""Check single-pass SRT/WebVTT cue timing against actual Chromium HLS frames.

Synthetic, local-only media. This validates the completed subtitle artifact's
rendering primitives, not a Venaryo HTTP route or integrated player feature.
Run from the repository root with FFmpeg, aiohttp, Playwright and CHROME.
"""

import asyncio
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from aiohttp import web
from playwright.async_api import async_playwright

HLS = Path("packages/web/node_modules/hls.js/dist/hls.light.min.js").resolve()


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", *args],
                   check=True, timeout=30)


def generate(root, offset):
    alternate = root / "alternate.srt"
    selected = root / "selected.srt"
    alternate.write_text("1\n00:00:00,500 --> 00:00:01,500\nAlternate only\n", encoding="utf-8")
    selected.write_text("1\n00:00:00,700 --> 00:00:01,900\nOlá, mundo!\n\n"
                        "2\n00:00:03,000 --> 00:00:04,000\nLate cue\n", encoding="utf-8")
    source = root / "source.mkv"
    ffmpeg("-f", "lavfi", "-i", "color=black:size=160x96:rate=25",
           "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
           "-i", str(alternate), "-i", str(selected), "-t", "5",
           "-map", "0:v", "-map", "1:a", "-map", "2:s", "-map", "3:s",
           "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=red:t=fill:enable='between(t,0.7,1.9)',"
           "drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='between(t,3,4)'",
           "-c:v", "libx264", "-threads:v", "1", "-g", "25", "-c:a", "aac",
           "-c:s", "srt", "-disposition:s:0", "0", "-disposition:s:1", "forced",
           "-output_ts_offset", str(offset), str(source))
    ffmpeg("-f", "matroska", "-i", str(source), "-map", "0:0", "-map", "0:1",
           "-c", "copy", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
           "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "event",
           "-hls_segment_filename", str(root / "segment-%06d.ts"), str(root / "index.m3u8"),
           "-map", "0:3", "-vn", "-an", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
           "-c:s", "webvtt", "-f", "webvtt", str(root / "subtitle.vtt"))


async def verify(root):
    files = {"/index.m3u8": (root / "index.m3u8", "application/vnd.apple.mpegurl"),
             "/subtitle.vtt": (root / "subtitle.vtt", "text/vtt"),
             "/hls.js": (HLS, "text/javascript")}
    files.update({f"/{p.name}": (p, "video/mp2t") for p in root.glob("segment-*.ts")})

    async def serve(req):
        if req.path == "/":
            return web.Response(text='<video muted controls><track kind="subtitles" '
                                'srclang="pt" label="Selected" src="/subtitle.vtt" default></video>'
                                '<script src="/hls.js"></script>', content_type="text/html")
        if req.path in files:
            path, mime = files[req.path]
            return web.FileResponse(path, headers={"Content-Type": mime})
        raise web.HTTPNotFound()

    app = web.Application()
    app.router.add_get("/{path:.*}", serve)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", 0).start()
    try:
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(executable_path=os.environ.get("CHROME"),
                                                       headless=True)
            try:
                page = await browser.new_page()
                await page.goto(f"http://127.0.0.1:{runner.addresses[0][1]}/")
                result = await asyncio.wait_for(page.evaluate('''async () => {
                    const video = document.querySelector('video');
                    const track = document.querySelector('track');
                    const loaded = new Promise((resolve, reject) => {
                        if (track.readyState === 2) resolve();
                        else { track.addEventListener('load', resolve, {once:true});
                               track.addEventListener('error', reject, {once:true}); }
                    });
                    track.track.mode = 'showing';
                    const hls = new Hls({enableWorker:false});
                    let fatal = null;
                    hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) fatal = data.details; });
                    const ready = new Promise(resolve => video.addEventListener('canplay',resolve,{once:true}));
                    hls.loadSource('/index.m3u8'); hls.attachMedia(video);
                    await Promise.all([ready, loaded]);
                    await video.play();
                    await new Promise(resolve=>setTimeout(resolve,450));
                    video.pause();
                    const advanced = video.currentTime;
                    const cues = Array.from(track.track.cues, cue=>[cue.startTime,cue.endTime,cue.text]);
                    const canvas = document.createElement('canvas'); canvas.width=160; canvas.height=96;
                    const ctx = canvas.getContext('2d');
                    const samples = [];
                    for (const position of [0.25,1.1,2.4,3.4,4.4,1.2]) {
                        const seeked = new Promise(resolve=>video.addEventListener('seeked',resolve,{once:true}));
                        video.currentTime=position;
                        await seeked;
                        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
                        ctx.drawImage(video,0,0,160,96);
                        samples.push({position:video.currentTime,
                                      pixel:Array.from(ctx.getImageData(20,20,1,1).data).slice(0,3),
                                      active:Array.from(track.track.activeCues,c=>c.text)});
                    }
                    const result = {advanced,cues,samples,fatal,frames:video.getVideoPlaybackQuality().totalVideoFrames};
                    hls.destroy(); return result;
                }'''), timeout=25)
                assert not result["fatal"] and result["advanced"] > 0.2 and result["frames"] > 0, result
                expected_cues = [(0.7, 1.9, "Olá, mundo!"), (3, 4, "Late cue")]
                assert len(result["cues"]) == 2, result
                for actual, expected in zip(result["cues"], expected_cues):
                    assert abs(actual[0] - expected[0]) < 0.1 and abs(actual[1] - expected[1]) < 0.1, result
                    assert actual[2] == expected[2], result
                for sample, color, cue in zip(result["samples"], ["black","red","black","blue","black","red"],
                                              [None,"Olá, mundo!",None,"Late cue",None,"Olá, mundo!"]):
                    r,g,b = sample["pixel"]
                    assert ((color == "black" and max(r,g,b) < 30) or
                            (color == "red" and r > 150 and max(g,b) < 50) or
                            (color == "blue" and b > 150 and max(r,g) < 50)), result
                    assert sample["active"] == ([cue] if cue else []), result
                print("Verified decoded frame colors, selected cues, and forward/backward seeks:", result)
            finally:
                await browser.close()
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    for offset in (0, 2.5):
        with TemporaryDirectory(prefix="venaryo-subrip-browser-") as directory:
            root = Path(directory)
            print(f"Testing source timestamp offset {offset}s", flush=True)
            generate(root, offset)
            asyncio.run(verify(root))
