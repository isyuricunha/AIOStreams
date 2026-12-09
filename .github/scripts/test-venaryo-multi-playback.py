"""Exercise concurrent built-SPA playback of distinct authorized synthetic media.

Run after building packages/web, with ffmpeg, ffprobe, aiohttp and Playwright.
Loopback fixture API, actual HTTP media and real browser decoders. No production
accounts, provider requests, simulated media events or altered player timers.
"""
import asyncio
from collections import Counter
import json
import os
from pathlib import Path
import runpy
import subprocess
from tempfile import TemporaryDirectory
import time

# Avoid the asyncio SSL sendfile race on cancelled Range reads.
# aiohttp keeps its ordinary Range semantics with its chunked file writer.
os.environ.setdefault("AIOHTTP_NOSENDFILE", "1")
from aiohttp import web
from playwright.async_api import async_playwright

DIST = Path("packages/web/dist").resolve()
synthetic_tls = runpy.run_path(str(Path(__file__).with_name("test-venaryo-browser-startup.py")))["synthetic_tls"]
DURATION = 75
CASES = {
    "mp4": {"id": "11" * 16, "source": "21" * 16, "size": "1280x720", "v": "h264", "a": "aac", "file": "clip.mp4", "container": "mp4"},
    "webm": {"id": "12" * 16, "source": "22" * 16, "size": "640x360", "v": "vp9", "a": "opus", "file": "clip.webm", "container": "webm"},
    "hls": {"id": "13" * 16, "source": "23" * 16, "size": "1920x1080", "v": "h264", "a": "aac", "file": "index.m3u8", "container": "m3u8"},
}
VIEWER = "aa" * 16

def generate(root):
    for index, (name, case) in enumerate(CASES.items()):
        folder = root / name
        folder.mkdir()
        width, height = map(int, case["size"].split("x"))
        video = ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "7", "-row-mt", "1", "-b:v", "600k"] if name == "webm" else ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "25"]
        output = ["-movflags", "+faststart"] if name == "mp4" else [
            "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod", "-hls_segment_filename", str(folder / "segment-%03d.ts")
        ] if name == "hls" else []
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", "-xerror",
            "-f", "lavfi", "-i", f"testsrc2=size={width}x{height}:rate=24",
            "-f", "lavfi", "-i", f"sine=frequency={440+index*120}:sample_rate=48000",
            "-map", "0:v:0", "-map", "1:a:0", "-t", str(DURATION),
            *video, "-threads:v", "2", "-g", "48", "-pix_fmt", "yuv420p",
            "-c:a", "libopus" if name == "webm" else "aac", "-ac", "2", "-b:a", "96k",
            *output, str(folder / case["file"]),
        ], check=True, timeout=150)
        info = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,channels",
            "-of", "json", str(folder / case["file"])
        ], timeout=20))
        streams = {s["codec_type"]: s for s in info["streams"]}
        assert streams["video"]["codec_name"] == case["v"]
        assert (streams["video"]["width"], streams["video"]["height"]) == (width, height)
        assert streams["audio"]["codec_name"] == case["a"] and streams["audio"]["channels"] == 2
        print("Fixture", name, case["size"], case["v"], case["a"],
              sum(p.stat().st_size for p in folder.iterdir()), "bytes", flush=True)

async def verify(root, tls, pin):
    origin = ""
    counters = Counter()
    sessions = Counter()
    unexpected = []
    assets = {p.relative_to(root).as_posix(): p for folder in CASES for p in (root / folder).iterdir()}
    ids = {v["id"]: k for k, v in CASES.items()}
    source_ids = {v["source"]: k for k, v in CASES.items()}
    def title(name):
        return {"Id": CASES[name]["id"], "Type":"Movie", "Name": "Synthetic "+name, "MediaType":"Video",
                "RunTimeTicks": DURATION * 10_000_000, "UserData": {}, "MediaStreams":[]}
    def source(name):
        c = CASES[name]
        return {"Id": c["source"], "Name": name, "Type":"Default", "Protocol":"Http", "Container": c["container"],
                "IsRemote":True, "SupportsDirectPlay":True, "SupportsTranscoding":False,
                "Path":origin+"/media/"+name+"/"+c["file"], "RunTimeTicks": DURATION*10_000_000, "MediaStreams":[]}
    async def serve(req):
        path = req.path.removeprefix("/jellyfin")
        if req.path.startswith("/jellyfin-web/"):
            asset = (DIST / req.path.removeprefix("/jellyfin-web/")).resolve()
            if asset.is_relative_to(DIST) and asset.is_file():
                return web.FileResponse(asset)
            raise web.HTTPNotFound()
        if path == "/web/":
            return web.FileResponse(DIST / "index.html")
        if path.startswith("/media/"):
            relative = path.removeprefix("/media/")
            asset = assets.get(relative)
            if not asset:
                raise web.HTTPNotFound()
            name = relative.split("/")[0]
            counters[(name, "requests")] += 1
            if relative.endswith(CASES[name]["file"]):
                counters[(name, "opens")] += 1
            if req.headers.get("Range"):
                counters[(name, "range")] += 1
            mime = {".mp4":"video/mp4",".webm":"video/webm",".m3u8":"application/vnd.apple.mpegurl",".ts":"video/mp2t"}[asset.suffix]
            return web.FileResponse(asset, headers={"Content-Type":mime, "Cache-Control":"no-store"})
        body = await req.json() if req.method == "POST" and req.content_length else {}
        if path == "/System/Info/Public":
            return web.json_response({"Id":"server","ServerName":"Fixture","Version":"10.10.0",
                                      "aiostreams":{"features":{"versions":1}}})
        if path == "/System/Info":
            return web.json_response({})
        if path == "/Users/Me":
            return web.json_response({"Id":VIEWER,"Name":"Fixture","Configuration":{},"Policy":{}})
        if path.endswith("/Items") and req.query.get("Ids"):
            return web.json_response({"Items":[title(ids[i]) for i in req.query["Ids"].split(",") if i in ids],"TotalRecordCount":1})
        if path.endswith("/PlaybackInfo"):
            item_id = path.split("/")[-2]
            name = ids[item_id]
            requested = body.get("MediaSourceId") or req.query.get("MediaSourceId")
            assert requested in (None, "", CASES[name]["id"], CASES[name]["source"]), (name, requested)
            if requested == CASES[name]["source"]:
                counters[(name, "named")] += 1
            return web.json_response({"PlaySessionId":"session-"+name,"MediaSources":[source(name)]})
        if path.startswith("/Sessions/Playing"):
            sid = body.get("MediaSourceId")
            if sid in source_ids:
                name = source_ids[sid]
                assert body.get("ItemId") == CASES[name]["id"]
                sessions[(name,path)] += 1
            return web.Response(status=204)
        if path.endswith("/Venaryo/Prepare") or path.endswith("/stream"):
            unexpected.append(path)
            raise web.HTTPNotFound()
        return web.json_response({"Items":[],"TotalRecordCount":0})
    app = web.Application()
    app.router.add_route("*","/{path:.*}",serve)
    runner = web.AppRunner(app,access_log=None,shutdown_timeout=.2)
    await runner.setup()
    try:
        site = web.TCPSite(runner,"127.0.0.1",0,ssl_context=tls)
        await site.start()
        origin = "https://127.0.0.1:"+str(runner.addresses[0][1])
        async with async_playwright() as p:
            browser = await p.chromium.launch(executable_path=os.environ.get("CHROME"),
                args=["--autoplay-policy=no-user-gesture-required","--ignore-certificate-errors-spki-list="+pin])
            contexts = []
            pages = {}
            errors = []
            try:
                for name,c in CASES.items():
                    ctx = await browser.new_context()
                    contexts.append(ctx)
                    await ctx.add_init_script("""(() => {
                      if (window.top !== window || location.origin !== """ + json.dumps(origin) + """) return;
                      localStorage.setItem('aiostreams-web-skip-versions','true');
                      localStorage.setItem('aiostreams-web-venaryo-automatic','false');
                      localStorage.setItem('aiostreams-web-player-engine',JSON.stringify('browser'));
                      localStorage.setItem('jellyfin_credentials',JSON.stringify({Servers:[{
                        Id:'server',ManualAddress:location.origin+'/jellyfin',AccessToken:'fixture',
                        UserId:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',DateLastAccessed:Date.now(),LastConnectionMode:2
                      }]}));
                    })()""")
                    page = await ctx.new_page()
                    page.on("pageerror",lambda error,name=name: errors.append((name,str(error))))
                    pages[name] = page
                start=time.monotonic()
                async def open_page(name):
                    c=CASES[name]
                    page=pages[name]
                    await page.goto(origin+"/jellyfin/web/#/play/"+c["id"]+"?source="+c["source"],wait_until="domcontentloaded")
                    await page.wait_for_function("""() => {const v=document.querySelector('video');return v && v.currentTime>0.5 && v.getVideoPlaybackQuality().totalVideoFrames>5}""",timeout=25_000)
                    print(name,"first decoded playback",round(time.monotonic()-start,2),"s",flush=True)
                await asyncio.gather(*(open_page(n) for n in CASES))
                async def snapshot(name):
                    return await pages[name].evaluate("""() => {
                      const v=document.querySelector('video');
                      const q=v.getVideoPlaybackQuality();
                      return {time:v.currentTime,duration:v.duration,paused:v.paused,seeking:v.seeking,ended:v.ended,
                        frames:q.totalVideoFrames,dropped:q.droppedVideoFrames,width:v.videoWidth,height:v.videoHeight,error:v.error?.code??null};
                    }""")
                before = dict(zip(CASES,await asyncio.gather(*(snapshot(n) for n in CASES))))
                # All three sessions are active at once for a real wall-clock interval.
                await asyncio.sleep(25)
                after = dict(zip(CASES,await asyncio.gather(*(snapshot(n) for n in CASES))))
                for name in CASES:
                    b,a=before[name],after[name]
                    assert a["error"] is None and not a["paused"] and not a["ended"], (name,a)
                    assert a["time"]-b["time"] >= 20 and a["frames"]-b["frames"] >= 300,(name,b,a)
                    assert (a["width"],a["height"]) == tuple(map(int,CASES[name]["size"].split("x"))),(name,a)
                    print(name,"concurrent advance",round(a["time"]-b["time"],2),"s, frames",a["frames"]-b["frames"],"dropped",a["dropped"]-b["dropped"],flush=True)
                # Pause one, seek another forward and one backward, independently.
                await pages["mp4"].evaluate("document.querySelector('video').pause()")
                paused=(await snapshot("mp4"))["time"]
                await asyncio.gather(pages["webm"].evaluate("document.querySelector('video').currentTime=50"),
                                     pages["hls"].evaluate("document.querySelector('video').currentTime=12"))
                await pages["webm"].wait_for_function("document.querySelector('video')?.currentTime > 50.5 && !document.querySelector('video').seeking",timeout=15_000)
                await pages["hls"].wait_for_function("document.querySelector('video')?.currentTime > 12.5 && document.querySelector('video')?.currentTime < 20 && !document.querySelector('video').seeking",timeout=15_000)
                await asyncio.sleep(3)
                assert abs((await snapshot("mp4"))["time"]-paused)<.15
                await pages["mp4"].evaluate("document.querySelector('video').play()")
                await pages["mp4"].wait_for_function("(t)=>document.querySelector('video')?.currentTime>t+0.5",arg=paused,timeout=10_000)
                # Resume to near end via the actual media timeline. No fake ended events.
                for name in CASES:
                    await pages[name].evaluate("document.querySelector('video').currentTime=71")
                # The application may remove the video on normal completion.
                for name in CASES:
                    await pages[name].wait_for_function("!document.querySelector('video') || document.querySelector('video').ended",timeout=20_000)
                    print(name,"natural end reached",flush=True)
                assert not unexpected,unexpected
                assert not errors,errors
                print("Concurrent playback duration wall seconds:",round(time.monotonic()-start,2),flush=True)
                print("Media request counts:",{n:{k:v for (name,k),v in counters.items() if name==n} for n in CASES},flush=True)
                assert all(counters[(n,"requests")]>0 and counters[(n,"named")]>0 for n in CASES)
                assert counters[("hls","opens")]==1, counters
                assert counters[("mp4","range")]>0 and counters[("webm","range")]>0
            finally:
                await asyncio.gather(*(ctx.close() for ctx in contexts))
                await browser.close()
    finally:
        await runner.cleanup()

if __name__ == "__main__":
    with TemporaryDirectory(prefix="venaryo-multi-playback-") as directory:
        root=Path(directory)
        generate(root)
        tls,pin=synthetic_tls(root)
        asyncio.run(verify(root,tls,pin))
