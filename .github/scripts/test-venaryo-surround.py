"""Validate AAC-LC 5.1 MPEG-TS HLS in the installed Chromium/hls.js light.

Run from the repo root with aiohttp, Playwright, FFmpeg and CHROME installed.
Only synthetic media and a loopback HTTP server are used. WebAudio verifies
six independently decoded channels; it does not verify physical speakers.
"""

import asyncio
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from aiohttp import web
from playwright.async_api import async_playwright

FREQUENCIES = (440, 480, 520, 60, 600, 640)
HLS = Path("packages/web/node_modules/hls.js/dist/hls.light.min.js").resolve()


def generate(root, codec):
    source = root / "source.mkv"
    audio = "aevalsrc=" + "|".join(
        f"{0.1 if codec == 'dts' and freq == 60 else 0.05}*sin(2*PI*{freq}*t)" for freq in FREQUENCIES
    ) + (":s=48000:c=5.1" if codec == "aac" else ":s=48000:c=5.1(side)")
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-xerror",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25",
        "-f", "lavfi", "-i", audio, "-t", "6", "-c:v", "libx264",
        "-threads:v", "1", "-pix_fmt", "yuv420p", "-g", "25",
        "-c:a", "dca" if codec == "dts" else codec,
        *(["-strict", "-2"] if codec in ("dts", "truehd") else []),
        *(["-profile:a", "aac_low"] if codec == "aac" else ["-b:a", "448k"] if codec in ("ac3", "eac3") else []), str(source),
    ], check=True, timeout=30)
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", str(source),
        "-map", "0:v:0", "-map", "0:a:0", "-c:v", "copy",
        *(["-c:a", "copy"] if codec == "aac" else [
            "-c:a", "aac", "-af", "pan=5.1|FL=FL|FR=FR|FC=FC|LFE=LFE|BL=SL|BR=SR",
            "-profile:a", "aac_low", "-b:a", "384k",
        ]), "-f", "hls",
        "-hls_time", "1", "-hls_list_size", "0",
        "-hls_segment_filename", str(root / "segment-%03d.ts"),
        str(root / "media.m3u8"),
    ], check=True, timeout=30)


async def verify(root):
    files = {"/media.m3u8": (root / "media.m3u8", "application/vnd.apple.mpegurl")}
    files.update({f"/{p.name}": (p, "video/mp2t") for p in root.glob("segment-*.ts")})
    files["/hls.js"] = (HLS, "text/javascript")

    async def serve(req):
        if req.path == "/":
            return web.Response(text='<video controls></video><script src="/hls.js"></script>',
                                content_type="text/html")
        if req.path in files:
            path, mime = files[req.path]
            return web.FileResponse(path, headers={"Content-Type": mime})
        raise web.HTTPNotFound()

    app = web.Application()
    app.router.add_get("/{path:.*}", serve)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = runner.addresses[0][1]
    try:
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                executable_path=os.environ.get("CHROME"), headless=True,
                args=["--autoplay-policy=no-user-gesture-required"],
            )
            try:
                page = await browser.new_page()
                await page.goto(f"http://127.0.0.1:{port}/")
                result = await asyncio.wait_for(page.evaluate('''async () => {
                    const video = document.querySelector('video');
                    const context = new AudioContext({sampleRate: 48000});
                    await context.resume();
                    const source = context.createMediaElementSource(video);
                    const splitter = context.createChannelSplitter(6);
                    source.connect(splitter);
                    const analysers = Array.from({length: 6}, (_, index) => {
                        const analyser = context.createAnalyser();
                        analyser.fftSize = 8192;
                        analyser.smoothingTimeConstant = 0;
                        splitter.connect(analyser, index);
                        return analyser;
                    });
                    const sink = context.createGain();
                    sink.gain.value = 0;
                    source.connect(sink).connect(context.destination);
                    const hls = new Hls({enableWorker: false});
                    let fatal = null;
                    hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) fatal = data.details; });
                    const ready = new Promise(resolve => video.addEventListener('canplay', resolve, {once: true}));
                    hls.loadSource('/media.m3u8');
                    hls.attachMedia(video);
                    await ready;
                    await video.play();
                    await new Promise(resolve => setTimeout(resolve, 1800));
                    const channels = analysers.map(analyser => {
                        const data = new Float32Array(analyser.frequencyBinCount);
                        analyser.getFloatFrequencyData(data);
                        let peak = 0;
                        for (let i = 1; i < data.length; i++) if (data[i] > data[peak]) peak = i;
                        return {hz: Math.round(peak * context.sampleRate / analyser.fftSize), db: data[peak]};
                    });
                    const info = await navigator.mediaCapabilities.decodingInfo({type: 'media-source', audio: {
                        contentType: 'audio/mp4; codecs="mp4a.40.2"', channels: '6',
                        bitrate: 512000, samplerate: 48000,
                    }});
                    const result = {currentTime: video.currentTime, frames: video.getVideoPlaybackQuality().totalVideoFrames,
                                    channels, info, fatal};
                    hls.destroy();
                    await context.close();
                    return result;
                }'''), timeout=20)
                assert result["currentTime"] > 0.8 and result["frames"] > 10, result
                assert not result["fatal"], result
                assert result["info"]["supported"] and result["info"]["smooth"], result
                assert len(result["channels"]) == 6, result
                assert all(abs(ch["hz"] - freq) < 8 and ch["db"] > -50
                           for ch, freq in zip(result["channels"], FREQUENCIES)), result
                print("Verified six distinct AAC-LC channels, media capability, and video advancement:", result)
            finally:
                await browser.close()
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    for codec in ("aac", "ac3", "eac3", "dts", "truehd"):
        with TemporaryDirectory(prefix="venaryo-surround-") as directory:
            root = Path(directory)
            print(f"Testing {codec} -> AAC-LC 5.1", flush=True)
            generate(root, codec)
            asyncio.run(verify(root))
