"""Exercise the built SPA over HTTPS using only local synthetic media.

Run from the repo root after building packages/web. Requires ffmpeg with
libx264, OpenSSL, aiohttp and Playwright. CHROME can name a Chromium executable.
"""

import argparse
import asyncio
import base64
import hashlib
import os
from pathlib import Path
import ssl
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import parse_qs, urlsplit

from aiohttp import web
from playwright.async_api import async_playwright


DIST = Path("packages/web/dist").resolve()
ITEM = "ab" * 16
VIEWER = "aa" * 16
SERIES = "bc" * 16
GRANT = "cc" * 16
SESSION = "00000000-0000-4000-8000-000000000111"
OFFER = "00000000-0000-4000-8000-000000000222"
SOURCES = {name: f"{i:02x}" * 16 for i, name in enumerate(
    ("native", "slow", "invalid", "switch", "next", "offline", "prepared", "named", "header", "headerbad", "relay", "retry", "stall"), 1)}
NAMES = {v: k for k, v in SOURCES.items()}
HLS = f"/Videos/{ITEM}/Venaryo/{SOURCES['prepared']}/{GRANT}"
NAMED_HLS = f"/Videos/{ITEM}/Venaryo/{SOURCES['named']}/{GRANT}"
HEADER_HLS = f"/Videos/{ITEM}/Venaryo/{SOURCES['header']}/{GRANT}"
RELAY = f"/Videos/{ITEM}/Venaryo/{SOURCES['relay']}/{GRANT}"
TITLE = {
    "Id": ITEM, "Type": "Movie", "Name": "Synthetic clip", "MediaType": "Video",
    "RunTimeTicks": 40_000_000, "UserData": {}, "MediaStreams": [],
}


async def poll(predicate, seconds=10):
    async with asyncio.timeout(seconds):
        while not predicate():
            await asyncio.sleep(.1)


def synthetic_tls(tmp):
    key, cert = tmp / "key.pem", tmp / "cert.pem"
    subprocess.run([
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        "-keyout", str(key), "-out", str(cert), "-subj", "/CN=localhost",
        "-addext", "subjectAltName=IP:127.0.0.1",
    ], check=True, stderr=subprocess.DEVNULL)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    pubkey = subprocess.check_output(["openssl", "pkey", "-in", str(key), "-pubout", "-outform", "DER"])
    return tls, base64.b64encode(hashlib.sha256(pubkey).digest()).decode("ascii")


async def verify(clip, tls, pin, optional_subtitle_off=False, named_retry=False, discovery_retry=False, discovery_progress=False, progress_watchdog=False, persistent_stall=False, prepared_recovery=False, managed_stall=False, prepared_stall=False, running_renewal=False, ranked_startup=False, alternate_audio=False, audio_evidence=False, audio_repair=False, audio_repair_surround=False):
    reports = []
    repairs = []
    repair_segments = []
    repair_path = NAMED_HLS
    ranked_kind = "Movie"
    ranked_capability = True
    ranked_status = 503
    alternate_reads = []
    ranked_prepare = []
    ranked_reads = []
    unblock = asyncio.Event()
    available = asyncio.Event()
    origin = ""
    named_renewals = []
    relay_prepares = []
    relay_reads = []
    relay_native_reads = []
    header_prepares = []
    header_media_requests = []
    header_segment_requests = []
    header_list_requests = []
    failed_header_prepares = []
    header_failure_list = False
    header_growing = False
    growing_manifest_requests = 0
    retry_named_requests = []
    retry_renewal_flags = []
    retry_media_requests = []
    retry_permanent = False
    retry_expiry_case = False
    retry_expired = False
    retry_denied = []
    discovery_requests = []
    discovery_still_empty = False
    progress_release = asyncio.Event()
    progress_requests = []
    stall_manifests = []
    stall_blocked = asyncio.Event()
    stall_release = asyncio.Event()
    stall_requests = []
    alternate_requests = []
    prepared_lease_fails = False
    prepared_releases = []
    prepared_native_requests = []
    prepared_renewals = []
    prepared_prepares = []
    renewal_expire = asyncio.Event()
    renewal_requests = []
    renewal_manifest = []
    renewal_denied = []
    renewal_fresh_segments = []
    managed_releases = []
    managed_active = set()
    managed_manifest_reads = []
    managed_blocked = asyncio.Event()
    managed_paths = [HEADER_HLS, HEADER_HLS.replace(GRANT, "dd" * 16)]

    async def http(req):
        nonlocal growing_manifest_requests
        path = req.path.removeprefix("/jellyfin")
        if req.path.startswith("/jellyfin-web/"):
            asset = (DIST / req.path.removeprefix("/jellyfin-web/")).resolve()
            if asset.is_relative_to(DIST) and asset.is_file():
                return web.FileResponse(asset)
            raise web.HTTPNotFound()
        if path == "/web/":
            return web.FileResponse(DIST / "index.html")
        body = await req.json() if req.method == "POST" and req.content_length else {}
        if path.endswith("/stream"):
            sid = next((v for k, v in req.query.items() if k.lower() == "mediasourceid"), None)
            if audio_repair:
                raise web.HTTPFound("/media/repair.mp4" if sid in (SOURCES["named"], SOURCES["native"]) else "/media/tone.mp4")
            raise web.HTTPFound("/media/" + NAMES.get(sid, "native"))
        if running_renewal and path == "/media/renewal/index.m3u8":
            token = req.query.get("token")
            assert token in ("old", "fresh")
            renewal_manifest.append(token)
            manifest = (clip.parent / "stall.m3u8").read_text()
            manifest = "\n".join(line + "?token=" + token if line.endswith(".ts") else line
                                  for line in manifest.splitlines()) + "\n"
            return web.Response(text=manifest, content_type="application/vnd.apple.mpegurl",
                                headers={"Cache-Control":"no-store"})
        if running_renewal and path.startswith("/media/renewal/seg") and path.endswith(".ts"):
            name = path.rsplit("/", 1)[-1]
            assert name in {f"seg{i}.ts" for i in range(40)}
            token = req.query.get("token")
            assert token in ("old", "fresh")
            if token == "old" and int(name[3:-3]) >= 5:
                await renewal_expire.wait()
                renewal_denied.append(name)
                raise web.HTTPForbidden()
            if token == "fresh":
                renewal_fresh_segments.append(int(name[3:-3]))
            return web.FileResponse(clip.parent / name, headers={"Content-Type":"video/mp2t","Cache-Control":"no-store"})
        if running_renewal and path == "/media/renewal/fixture.vtt":
            return web.Response(text="WEBVTT\n\n00:00:00.000 --> 00:00:39.000\nSynthetic selected subtitle\n", content_type="text/vtt")
        if progress_watchdog and path == "/media/stall/index.m3u8":
            stall_manifests.append(True)
            if len(stall_manifests) >= 2 and not persistent_stall:
                stall_release.set()
            return web.FileResponse(clip.parent / "stall.m3u8", headers={
                "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store"})
        if progress_watchdog and path.startswith("/media/stall/seg") and path.endswith(".ts"):
            name = path.rsplit("/", 1)[-1]
            assert name in {f"seg{i}.ts" for i in range(40)}
            stall_requests.append((len(stall_manifests),name))
            cutoff = 8 if persistent_stall and len(stall_manifests) >= 2 else 4
            if int(name[3:-3]) >= cutoff and not stall_release.is_set():
                stall_blocked.set()
                await stall_release.wait()
            return web.FileResponse(clip.parent / name, headers={
                "Content-Type": "video/mp2t", "Cache-Control": "no-store"})
        if persistent_stall and path == "/media/alternate.mp4":
            alternate_requests.append(req.headers.get("Range"))
            stall_release.set()
            return web.FileResponse(clip.parent / "alternate.mp4",headers={"Content-Type":"video/mp4","Cache-Control":"no-store"})
        if audio_repair and path in ("/media/repair.mp4", "/media/tone.mp4"):
            return web.FileResponse(clip.parent / path.rsplit("/",1)[-1],
                                    headers={"Content-Type":"video/x-matroska" if path.endswith(".mkv") else "video/mp4"})
        if audio_repair and path == repair_path + "/index.m3u8":
            return web.FileResponse(clip.parent / "repair.m3u8", headers={"Content-Type":"application/vnd.apple.mpegurl"})
        if audio_repair and path.startswith(repair_path + "/repair") and path.endswith(".ts"):
            name = path.rsplit("/",1)[-1]
            assert name in {f"repair{i}.ts" for i in range(40)}
            repair_segments.append(name)
            return web.FileResponse(clip.parent / name, headers={"Content-Type":"video/mp2t"})
        if audio_repair and (path == repair_path or path == repair_path + "/Lease"):
            return web.Response(status=204)
        if audio_evidence and path in ("/media/absent.mp4", "/media/quiet.mp4", "/media/tone.mp4"):
            return web.FileResponse(clip.parent / path.rsplit("/",1)[-1],headers={"Content-Type":"video/mp4","Cache-Control":"no-store"})
        if alternate_audio and path.startswith("/media/audio/"):
            name = path.removeprefix("/media/audio/")
            allowed = {"master.m3u8", "picture.m3u8", "english.m3u8", "portuguese.m3u8"}
            allowed.update(f"{track}{i}.ts" for track in ("picture", "english", "portuguese") for i in range(25))
            if name not in allowed:
                raise web.HTTPNotFound()
            alternate_reads.append(name)
            return web.FileResponse(clip.parent / name, headers={"Content-Type": "application/vnd.apple.mpegurl" if name.endswith(".m3u8") else "video/mp2t", "Cache-Control": "no-store"})
        if ranked_startup and path in ("/media/invalid", "/media/slow", "/media/next"):
            ranked_reads.append(path)
            if path.endswith("/invalid"):
                if ranked_status == 0:
                    raise web.HTTPFound(untrusted_origin + "/media/untrusted")
                return web.Response(status=ranked_status, headers={"Cache-Control": "no-store"})
            if path.endswith("/slow"):
                return web.Response(status=503, headers={"Cache-Control": "no-store"})
            return web.FileResponse(clip.parent / "ranked-av.mp4", headers={"Content-Type":"video/mp4"})
        if ranked_startup and path == "/media/untrusted":
            ranked_reads.append(path)
            return web.FileResponse(clip)
        if path.startswith("/media/"):
            case = path.rsplit("/", 1)[-1]
            if (prepared_recovery or prepared_stall) and case == "prepared":
                prepared_native_requests.append(True)
                if prepared_stall:
                    return web.FileResponse(clip.parent / "alternate.mp4")
            if case in ("retry", "retry-fresh"):
                retry_media_requests.append(case)
                if retry_expiry_case and case == "retry":
                    if retry_expired:
                        retry_denied.append(True)
                        raise web.HTTPForbidden()
                elif case == "retry" or retry_permanent:
                    return web.Response(body=b"temporary failure", content_type="video/mp4")
            if case in ("header", "headerbad"):
                header_media_requests.append(True)
                raise web.HTTPForbidden()
            if case == "slow":
                await available.wait()
            elif case == "switch":
                await unblock.wait()
            elif case == "relay":
                relay_native_reads.append(True)
                raise web.HTTPBadGateway()
            elif case in ("invalid", "named"):
                return web.Response(body=b"invalid clip", content_type="video/mp4")
            return web.FileResponse(clip)
        if path.endswith("/PlaybackInfo"):
            requested = body.get("MediaSourceId") or req.query.get("MediaSourceId")
            sid = requested or SOURCES["native"]
            if discovery_progress and not requested and body.get("VenaryoDiscoveryProgress") is True:
                progress_requests.append(body)
                response = web.StreamResponse(headers={"Content-Type": "application/x-ndjson"})
                await response.prepare(req)
                import json
                async def send(frame):
                    await response.write((json.dumps(frame) + "\n").encode())
                await send({"type":"progress","phase":"fetching","completed":1,"total":3})
                await progress_release.wait()
                await send({"type":"progress","phase":"processing","completed":3,"total":3})
                await send({"type":"result","data":{"PlaySessionId":"native-session","MediaSources":[{
                    "Id":SOURCES["native"],"Name":"native","Type":"Default","Protocol":"Http",
                    "Container":"mp4","SupportsDirectPlay":True,"SupportsTranscoding":False,
                    "Path":origin+"/media/native","MediaStreams":[]
                },{
                    "Id":SOURCES["next"],"Name":"next","Type":"Default","Protocol":"Http",
                    "Container":"mp4","SupportsDirectPlay":True,"SupportsTranscoding":False,
                    "Path":origin+"/media/next","MediaStreams":[]
                }]}})
                await response.write_eof()
                return response
            if discovery_retry and not requested:
                discovery_requests.append(dict(body))
                if body.get("Refresh") is not True or discovery_still_empty:
                    return web.json_response({"MediaSources": [], "PlaySessionId": "empty-session",
                                              "ErrorCode": "NoCompatibleStream",
                                              **({"VenaryoDiscoveryRetryable": True} if body.get("VenaryoDiscoveryStatus") is True else {})})
            if audio_repair:
                repaired = sid in (SOURCES["named"], SOURCES["native"])
                return web.json_response({"PlaySessionId":"audio-repair-session","MediaSources":[{
                    "Id":sid,"Name":"Audio repair fixture","Type":"Default","Protocol":"Http",
                    "Container":"mp4","IsRemote":True,
                    "SupportsDirectPlay":True,"SupportsTranscoding":False,
                    "Path":origin+("/media/repair.mp4" if repaired else "/media/tone.mp4"),
                    "MediaStreams":[{"Type":"Audio","Index":1,"Codec":("ac3" if audio_repair_surround else "eac3") if repaired else "aac","Channels":6 if audio_repair_surround else 1,"IsDefault":True}],
                    "RunTimeTicks":400_000_000,"aiostreams":{"id":sid}
                }]})
            if audio_evidence:
                cases={"native":"absent","next":"quiet","relay":"tone"}
                name=cases.get(NAMES.get(sid),"absent")
                return web.json_response({"PlaySessionId":"audio-evidence-session","MediaSources":[{
                    "Id":sid,"Name":name,"Type":"Default","Protocol":"Http",
                    "Container":"mp4","IsRemote":True,"SupportsDirectPlay":True,"SupportsTranscoding":False,
                    "Path":origin+"/media/"+name+".mp4",
                    # Deliberately identical metadata, including a generic
                    # audio track even in the genuinely video-only resource.
                    "MediaStreams":[{"Type":"Audio","Index":1,"Codec":"aac","IsDefault":True}],
                    "RunTimeTicks":100_000_000
                }]})
            if alternate_audio:
                return web.json_response({"PlaySessionId":"alternate-audio-session","MediaSources":[{
                    "Id":SOURCES["native"],"Name":"Alternate audio","Type":"Default","Protocol":"Http",
                    "Container":"m3u8","IsRemote":True,"SupportsDirectPlay":True,"SupportsTranscoding":False,
                    "Path":origin+"/media/audio/master.m3u8","MediaStreams":[],"RunTimeTicks":200_000_000
                }]})
            if ranked_startup:
                def ranked_version(case):
                    return {"Id":SOURCES[case],"Name":case,"Type":"Default","Protocol":"Http",
                            "Container":"mp4","IsRemote":True,"SupportsDirectPlay":True,
                            "SupportsTranscoding":False,"Path":origin+"/media/"+case,
                            "RunTimeTicks":40_000_000,"MediaStreams":[]}
                cases = ["invalid","slow","next"] if not requested else [NAMES[requested]]
                return web.json_response({"PlaySessionId":"ranked-session","MediaSources":[ranked_version(case) for case in cases]})
            if persistent_stall:
                def version(case):
                    return {"Id": SOURCES[case], "Name":case, "Type":"Default","Protocol":"Http",
                        "Container":"m3u8" if case=="stall" else "mp4",
                        "IsRemote":True,"SupportsDirectPlay":True,"SupportsTranscoding":False,
                        "Path":origin+("/media/stall/index.m3u8" if case=="stall" else "/media/alternate.mp4"),
                        "MediaStreams":[],"RunTimeTicks":400_000_000}
                cases = ["stall","next"] if requested in (None,"",ITEM) else [NAMES[requested]]
                return web.json_response({"PlaySessionId":"persistent-session","MediaSources":[version(case) for case in cases]})
            if progress_watchdog and sid == SOURCES["stall"]:
                return web.json_response({"PlaySessionId":"stall-session","MediaSources":[{
                    "Id":sid,"Name":"stall","Type":"Default","Protocol":"Http","Container":"m3u8",
                    "IsRemote":True,"SupportsDirectPlay":True,"SupportsTranscoding":False,
                    "Path":origin+"/media/stall/index.m3u8","MediaStreams":[],"RunTimeTicks":400_000_000
                }]})
            if running_renewal and sid == SOURCES["retry"]:
                fresh = body.get("VenaryoRenewSource") is True
                if fresh:
                    assert requested == sid and body.get("SkipSubtitles") is True
                    renewal_requests.append(sid)
                token = "fresh" if fresh else "old"
                return web.json_response({"PlaySessionId": "renewal-fresh" if fresh else "renewal-old",
                    **({"VenaryoSourceRenewed":True} if fresh else {}),
                    "MediaSources":[{"Id":sid,"Name":"renewal","Type":"Default","Protocol":"Http","Container":"m3u8",
                        "IsRemote":True,"SupportsDirectPlay":True,"SupportsTranscoding":False,
                        "Path":origin+"/media/renewal/index.m3u8?token="+token,
                        "RunTimeTicks":400_000_000,
                        "MediaStreams":[{"Type":"Subtitle","Index":2,"Codec":"vtt","Language":"por","Title":"Fixture subtitle",
                            "IsExternal":True,"DeliveryMethod":"External","DeliveryUrl":"/media/renewal/fixture.vtt",
                            "IsDefault":False,"IsForced":False}],
                        "DefaultSubtitleStreamIndex":-1,
                        "VenaryoOfferId":"offer-"+sid}]})
            if named_retry and sid == SOURCES["retry"]:
                assert requested == sid and not body.get("Refresh") and not body.get("Fresh")
                # The independent later-subtitle lookup is not a startup retry.
                if body.get("SkipSubtitles") is True:
                    retry_named_requests.append(sid)
                    retry_renewal_flags.append(body.get("VenaryoRenewSource") is True)
                path_name = "retry" if len(retry_named_requests) <= 1 else "retry-fresh"
                return web.json_response({"PlaySessionId": f"retry-session-{len(retry_named_requests)}",
                    **({"VenaryoSourceRenewed": True} if body.get("VenaryoRenewSource") is True and retry_expiry_case else {}),
                    "MediaSources": [{
                    "Id": sid, "Name": "retry", "Type": "Default", "Protocol": "Http", "Container": "mp4",
                    "SupportsDirectPlay": True, "SupportsTranscoding": False, "Path": origin + "/media/" + path_name,
                    "MediaStreams": [], "VenaryoOfferId": "offer-" + sid, "RunTimeTicks": 40_000_000,
                }]})
            if NAMES[sid] in ("header", "headerbad") or (header_failure_list and not requested):
                header_list_requests.append(body.get("VenaryoMediatedHeaders"))
                if body.get("VenaryoMediatedHeaders") is not True:
                    return web.json_response({"MediaSources": [], "PlaySessionId": ""})
                def mediated(source_id):
                    return {
                        "Id": source_id, "Name": NAMES[source_id], "Type": "Default", "Protocol": "Http",
                        "Container": "mp4", "SupportsDirectPlay": False, "SupportsDirectStream": False,
                        "SupportsTranscoding": False, "Path": "", "RequiredHttpHeaders": {},
                        "VenaryoRequiresMediation": True,
                        "MediaStreams": ([{"Type": "Subtitle", "Index": 2, "Codec": "subrip", "IsExternal": False,
                                           "IsDefault": False, "IsForced": False}] if optional_subtitle_off else []),
                        **({"DefaultSubtitleStreamIndex": -1} if optional_subtitle_off else {}),
                        "RunTimeTicks": 400_000_000 if managed_stall else 40_000_000,
                        "aiostreams": {"id": source_id, "type": "http", "name": "Synthetic", "description": "",
                                      "addon": "", "visualTags": [], "audioTags": [], "audioChannels": [], "languages": []},
                    }
                ids = [SOURCES["headerbad"], SOURCES["header"]] if not requested else [sid]
                return web.json_response({"PlaySessionId": "native-session", "MediaSources": [mediated(i) for i in ids]})
            return web.json_response({"PlaySessionId": "native-session", "MediaSources": [{
                "Id": sid, "Name": NAMES[sid], "Type": "Default", "Protocol": "Http",
                "Container": "mp4", "SupportsDirectPlay": True, "SupportsTranscoding": False,
                "Path": origin + "/media/" + NAMES[sid], "MediaStreams": [], "VenaryoOfferId": "offer-" + sid,
                **({"aiostreams": {"id": sid, "type": "http", "name": "Synthetic", "description": "",
                                 "addon": "", "visualTags": [], "audioTags": [], "audioChannels": [],
                                 "languages": []}} if NAMES[sid] in ("named", "relay") else {}),

            }]})
        if audio_repair and path.endswith("/Venaryo/Prepare"):
            assert body.get("MediaSourceId") in (SOURCES["named"], SOURCES["native"])
            assert body.get("VenaryoAudioRepair") is True
            assert "VenaryoDirectRelay" not in body
            if audio_repair_surround:
                profile = body["DeviceProfile"]
                assert profile.get("VenaryoAacSurround") is True
                assert any(row.get("MaxAudioChannels") == "6" for row in profile["TranscodingProfiles"])
            repairs.append(body)
            if body["MediaSourceId"] == SOURCES["native"]:
                raise web.HTTPNotFound()
            return web.json_response({"PlaySessionId":GRANT,"TranscodingUrl":repair_path+"/index.m3u8","VenaryoRuntimeTicks":400_000_000})
        if path.endswith("/Venaryo/Prepare") and body.get("MediaSourceId") == SOURCES["relay"]:
            relay_prepares.append(body)
            assert body.get("VenaryoDirectRelay") in (True, "prefer")
            assert body.get("DeviceProfile", {}).get("DirectPlayProfiles", [])[0]["Container"] == "mp4"
            return web.json_response({"PlaySessionId": GRANT, "VenaryoDirectUrl": RELAY + "/source.mp4", "VenaryoRuntimeTicks": 40_000_000})
        if path == RELAY + "/source.mp4":
            relay_reads.append(req.headers.get("Range"))
            return web.FileResponse(clip, headers={"Content-Type": "video/mp4", "Content-Disposition": "inline"})
        if path.endswith("/Venaryo/Prepare") and body.get("VenaryoDirectRelay") is True:
            raise web.HTTPNotFound()
        if ranked_startup and path.endswith("/Venaryo/Prepare"):
            ranked_prepare.append(bool(body.get("VenaryoAutomaticMediated")))
            raise web.HTTPNotFound()
        if path.endswith("/Venaryo/Prepare") and body.get("VenaryoAutomaticMediated"):
            sid = SOURCES["prepared"]
            prepared_prepares.append(True)
            return web.json_response({
                "MediaSourceId": sid, "PlaySessionId": GRANT, "TranscodingUrl": HLS + "/index.m3u8",
                "VenaryoObservation": {"SessionId": SESSION, "OfferId": OFFER},
                "MediaSource": {"Id": sid, "Type": "Default", "Container": "ts", "RunTimeTicks": 400_000_000 if prepared_stall else 40_000_000,
                                "DefaultSubtitleStreamIndex": -1, "aiostreams": {"id": sid},
                                "MediaStreams": [{"Type": "Video", "Index": 0, "Codec": "h264", "Width": 96, "Height": 64}]},
            })
        if path.endswith("/Venaryo/Prepare") and body.get("MediaSourceId") == SOURCES["named"]:
            return web.json_response({"PlaySessionId": GRANT, "TranscodingUrl": NAMED_HLS + "/index.m3u8"})
        if path.endswith("/Venaryo/Prepare") and body.get("MediaSourceId") == SOURCES["headerbad"]:
            failed_header_prepares.append(body)
            raise web.HTTPNotFound()
        if path.endswith("/Venaryo/Prepare") and body.get("MediaSourceId") == SOURCES["header"]:
            assert 'Token="fixture"' in req.headers.get("Authorization", "")
            assert body.get("VenaryoDirectRelay") == "prefer" or body.get("DeviceProfile", {}).get("DirectPlayProfiles") == []
            if managed_stall:
                if managed_active:
                    raise web.HTTPServiceUnavailable()
                assert len(header_prepares) < 2
                grant = managed_paths[len(header_prepares)]
                managed_active.add(grant)
                header_prepares.append(body)
                return web.json_response({"PlaySessionId": grant.rsplit("/", 1)[-1],
                                          "TranscodingUrl": grant + "/index.m3u8",
                                          "VenaryoRuntimeTicks": 400_000_000})
            header_prepares.append(body)
            return web.json_response({"PlaySessionId": GRANT, "TranscodingUrl": HEADER_HLS + "/index.m3u8", "VenaryoRuntimeTicks": 40_000_000})
        if managed_stall:
            for generation, grant in enumerate(managed_paths):
                if path == grant and req.method == "DELETE":
                    await asyncio.sleep(.3)
                    managed_active.discard(grant)
                    managed_releases.append(generation)
                    return web.Response(status=204)
                if path == grant + "/Lease":
                    return web.Response(status=204 if grant in managed_active else 404)
                if path == grant + "/index.m3u8":
                    assert grant in managed_active
                    managed_manifest_reads.append(generation)
                    manifest = (clip.parent / "stall.m3u8").read_text()
                    if generation == 0:
                        manifest = manifest.replace("#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-PLAYLIST-TYPE:EVENT")
                        manifest = manifest.split("seg3.ts")[0] + "seg3.ts\n"
                        managed_blocked.set()
                    return web.Response(text=manifest, content_type="application/vnd.apple.mpegurl",
                                        headers={"Cache-Control":"no-store"})
                if path.startswith(grant + "/seg") and path.endswith(".ts"):
                    assert grant in managed_active
                    name = path.rsplit("/",1)[-1]
                    assert name in {f"seg{i}.ts" for i in range(40)}
                    return web.FileResponse(clip.parent / name, headers={"Content-Type":"video/mp2t","Cache-Control":"no-store"})
        if path == HEADER_HLS + "/index.m3u8":
            if header_growing:
                growing_manifest_requests += 1
                manifest = (clip.parent / "header.m3u8").read_text().replace("#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-PLAYLIST-TYPE:EVENT")
                if growing_manifest_requests == 1:
                    manifest = manifest.split("header0.ts")[0] + "header0.ts\n"
                elif growing_manifest_requests < 4:
                    manifest = manifest.replace("#EXT-X-ENDLIST", "")
                return web.Response(text=manifest, content_type="application/vnd.apple.mpegurl")
            return web.FileResponse(clip.parent / "header.m3u8", headers={"Content-Type": "application/vnd.apple.mpegurl"})
        if path.startswith(HEADER_HLS + "/header") and path.endswith(".ts"):
            name = path.rsplit("/", 1)[-1]
            assert name in {f"header{i}.ts" for i in range(4)}
            header_segment_requests.append(name)
            if header_growing:
                assert growing_manifest_requests >= 2
            return web.FileResponse(clip.parent / name, headers={"Content-Type": "video/mp2t"})
        if path == NAMED_HLS + "/index.m3u8":
            await asyncio.sleep(4)
            raise web.HTTPGatewayTimeout()
        if path == NAMED_HLS + "/Lease":
            assert 'Token="fixture"' in req.headers.get("Authorization", "")
            named_renewals.append(True)
            raise web.HTTPServiceUnavailable()
        if (prepared_recovery or prepared_stall) and path == HLS and req.method == "DELETE":
            prepared_releases.append(True)
            return web.Response(status=204)
        if (prepared_recovery or prepared_stall) and path == HLS + "/Lease":
            assert 'Token="fixture"' in req.headers.get("Authorization", "")
            prepared_renewals.append(prepared_lease_fails)
            return web.Response(status=503 if prepared_lease_fails else 204)
        if prepared_stall and path.startswith(HLS + "/seg") and path.endswith(".ts"):
            name = path.rsplit("/", 1)[-1]
            assert name in {f"seg{i}.ts" for i in range(4)}
            return web.FileResponse(clip.parent / name, headers={"Content-Type":"video/mp2t"})
        if path == HLS + "/index.m3u8":
            if prepared_stall:
                manifest = (clip.parent / "stall.m3u8").read_text().replace("#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-PLAYLIST-TYPE:EVENT")
                manifest = manifest.split("seg3.ts")[0] + "seg3.ts\n"
                return web.Response(text=manifest, content_type="application/vnd.apple.mpegurl",
                                    headers={"Cache-Control":"no-store"})
            if prepared_recovery:
                return web.FileResponse(clip.parent / "header.m3u8", headers={"Content-Type": "application/vnd.apple.mpegurl"})
            raise web.HTTPServiceUnavailable()
        if prepared_recovery and path.startswith(HLS + "/header") and path.endswith(".ts"):
            name = path.rsplit("/", 1)[-1]
            assert name in {f"header{i}.ts" for i in range(4)}
            return web.FileResponse(clip.parent / name, headers={"Content-Type": "video/mp2t"})
        if path == "/System/Info":
            return web.json_response({"VenaryoAutomaticMediated": ranked_capability if ranked_startup else True, "VenaryoWebHls": True, "VenaryoDirectRelay": True, **({"VenaryoAudioRepair":True} if audio_repair else {})})
        if path == "/Users/Me":
            return web.json_response({"Id": VIEWER, "Name": "Fixture", "Configuration": ({"SubtitleMode": "None"} if optional_subtitle_off else {}), "Policy": {}})
        if ranked_startup and path == "/Shows/NextUp":
            return web.json_response({"Items":[{**TITLE,"Type":"Episode","SeriesId":SERIES,"IndexNumber":1,"ParentIndexNumber":1}],"TotalRecordCount":1})
        if path.endswith("/Items") and req.query.get("Ids"):
            dto = TITLE
            if ranked_startup:
                dto = ({**TITLE,"Id":SERIES,"Type":"Series"} if req.query.get("Ids")==SERIES else {**TITLE,"Type":ranked_kind})
            elif named_retry and retry_expiry_case:
                dto = {**TITLE,"Type":"Episode","SeriesId":SERIES,"IndexNumber":1,"ParentIndexNumber":1}
            return web.json_response({"Items": [dto], "TotalRecordCount": 1})
        if path == "/System/Info/Public":
            return web.json_response({"Id": "server", "ServerName": "Fixture", "Version": "10.10.0",
                                      **({"aiostreams": {"features": {"refreshVersions": 1, "renewSource": 1}}} if (named_retry or running_renewal) else {"aiostreams": {"features": {"refreshVersions": 1, "discoveryStatus": 1}}} if discovery_retry else {"aiostreams":{"features":{"refreshVersions":1,"discoveryProgress":1}}} if discovery_progress else {"aiostreams":{"features":{"versions":1}}} if (progress_watchdog or alternate_audio or audio_evidence) else {})})
        if path.startswith("/Sessions/Playing"):
            kind = path.removeprefix("/Sessions/Playing")
            reports.append((kind, body))
            if kind in ("/Attempt", "/Observation"):
                assert "Token=\"fixture\"" in req.headers.get("Authorization", "")
            if kind == "/Attempt":
                if body.get("MediaSourceId") == SOURCES["offline"]:
                    raise web.HTTPBadGateway()
                return web.json_response({"AttemptId": f"receipt-{len(reports)}"})
            return web.Response(status=204)
        return web.json_response({"Items": [], "TotalRecordCount": 0})

    def events(case, kind="/Observation", event=None):
        return [body for k, body in reports if k == kind and body.get("MediaSourceId") == SOURCES[case]
                and (event is None or body.get("Event") == event)]

    app = web.Application()
    app.router.add_route("*", "/{path:.*}", http)
    runner = web.AppRunner(app, access_log=None, shutdown_timeout=.1)
    await runner.setup()
    try:
        site = web.TCPSite(runner, "127.0.0.1", 0, ssl_context=tls)
        await site.start()
        origin = "https://127.0.0.1:" + str(runner.addresses[0][1])
        untrusted_origin = ""
        if ranked_startup:
            untrusted_dir = clip.parent / "untrusted-tls"
            untrusted_dir.mkdir()
            untrusted_tls, _ = synthetic_tls(untrusted_dir)
            untrusted_site = web.TCPSite(runner, "127.0.0.1", 0, ssl_context=untrusted_tls)
            await untrusted_site.start()
            untrusted_origin = "https://127.0.0.1:" + str(runner.addresses[1][1])
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(executable_path=os.environ.get("CHROME"),
                args=["--autoplay-policy=no-user-gesture-required", "--ignore-certificate-errors-spki-list=" + pin])
            init_script = """(() => {
              window.testOfflineProbes = 0;
              const fetchReal = window.fetch;
              window.fetch = function(resource, options) {
                if (options?.cache === 'no-store' && String(resource).endsWith('/System/Info/Public')) window.testOfflineProbes++;
                return fetchReal.call(this, resource, options);
              };
              localStorage.setItem('aiostreams-web-skip-versions', 'true');
              localStorage.setItem('aiostreams-web-venaryo-automatic', 'false');
              localStorage.setItem('aiostreams-web-player-engine', JSON.stringify('browser'));
              localStorage.setItem('jellyfin_credentials', JSON.stringify({Servers:[{
                Id:'server', ManualAddress:location.origin+'/jellyfin', AccessToken:'fixture',
                UserId:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', DateLastAccessed:Date.now(), LastConnectionMode:2
              }]}));
            })()"""
            context = await browser.new_context()
            await context.add_init_script(init_script)

            async def launch(target):
                page = await context.new_page()
                await page.goto(origin + "/jellyfin/web/" + target, wait_until="domcontentloaded")
                return page

            def play(case):
                return f"#/play/{ITEM}?source={SOURCES[case]}"

            if audio_repair:
                page = await launch(play("named"))
                await page.wait_for_function("()=>{const v=document.querySelector('video');return v?.currentTime>1 && v.videoWidth>0 && v.webkitAudioDecodedByteCount===0}",timeout=20000)
                await poll(lambda:len(repairs)==1,seconds=25)
                await page.wait_for_function("()=>{const v=document.querySelector('video');return v?.currentTime>=6 && v.videoWidth>0 && v.webkitAudioDecodedByteCount>0}",timeout=25000)
                assert repair_segments
                before=await page.evaluate("document.querySelector('video').currentTime")
                await page.wait_for_function("(before)=>document.querySelector('video').currentTime>before+2",arg=before,timeout=8000)
                print("PASS: modeled decoder-loss input (real video-only MP4) triggered one fixture API repair; real converted "+("5.1 " if audio_repair_surround else "")+"AAC/H.264 HLS advanced at",round(before,2),"seconds; one request.",flush=True)
                assert len(repairs)==1
                await page.close()
                page=await launch(play("next"))
                await page.wait_for_function("()=>{const v=document.querySelector('video');return v?.currentTime>8 && v.webkitAudioDecodedByteCount>0}",timeout=20000)
                assert len(repairs)==1
                print("PASS: healthy AAC playback was not replaced.",flush=True)
                await page.close()
                page=await launch(play("native"))
                await poll(lambda:len(repairs)==2,seconds=25)
                await page.wait_for_function("()=>{const v=document.querySelector('video');return v?.currentTime>10 && v.videoWidth>0 && v.webkitAudioDecodedByteCount===0}",timeout=20000)
                assert len(repairs)==2
                print("PASS: a genuinely video-only representation with a declined fixture preparation stayed on its original renderer.",flush=True)
                await page.close()
                await browser.close()
                return
            if audio_evidence:
                for case, expected in (("native","No decoded data observed"),("next","Decoded data observed"),("relay","Decoded data observed")):
                    await context.close()
                    context=await browser.new_context()
                    await context.add_init_script(init_script)
                    page=await launch(play(case))
                    await page.wait_for_function("()=>{const v=document.querySelector('video');return v?.currentTime>1 && v.videoWidth>0 && v.getVideoPlaybackQuality().totalVideoFrames>0}",timeout=15000)
                    await page.mouse.move(400,500)
                    await page.locator('button[data-name="statistics"]:visible').first.click(timeout=5000)
                    await page.locator('[data-ui="player-menu-item"]').filter(has_text="Playback").first.click(timeout=5000)
                    stats=page.locator('[data-ui="player-stats"]')
                    try:
                        await stats.get_by_text(expected,exact=True).wait_for(timeout=6000)
                    except Exception:
                        print("Audio evidence fixture diagnostic:",case,await page.locator("body").inner_text(),flush=True)
                        raise
                    assert await stats.get_by_text("Native media",exact=True).count()==1
                    counter=await page.evaluate("document.querySelector('video').webkitAudioDecodedByteCount")
                    assert (counter==0 if case=="native" else counter>0),counter
                    # Quiet encoded AAC is not a missing decoder. Do not
                    # unmute the user or switch versions based on this number.
                    await page.evaluate("document.querySelector('video').muted=true")
                    await stats.get_by_text("Muted",exact=True).wait_for(timeout=6000)
                    assert await stats.get_by_text(expected,exact=True).count()==1
                    print("Verified browser audio evidence:",case,"decoded bytes",counter,"mute preserved",flush=True)
                    if case == "relay":
                        # Reuse the actual player page after a positive counter.
                        # A new representation must not inherit stale evidence.
                        await page.evaluate("(target)=>location.hash=target",play("native"))
                        await page.wait_for_function("()=>{const v=document.querySelector('video');return v?.currentSrc.endsWith('/absent.mp4') && v.currentTime>1 && v.videoWidth>0}",timeout=15000)
                        assert await page.evaluate("document.querySelector('video').webkitAudioDecodedByteCount")==0
                        print("Verified counter resets on actual source switch.",flush=True)
                    await page.close()
                await browser.close()
                return
            if alternate_audio:
                # Chromium can advertise native HLS but not expose its AudioTrackList.
                # Exercise the actual MSE renderer on a browser capability profile
                # without native HLS; media requests, decode and switching are real.
                await context.add_init_script(r"""(() => {
                    const original=HTMLMediaElement.prototype.canPlayType;
                    HTMLMediaElement.prototype.canPlayType=function(type) {
                        if (/^(application\/vnd\.apple\.mpegurl|application\/x-mpegurl)$/i.test(type)) return '';
                        return original.call(this,type);
                    };
                })()""")
                page=await context.new_page()
                page_errors=[]
                page.on("pageerror",lambda exc:page_errors.append(str(exc)))
                await page.goto(origin+"/jellyfin/web/"+play("native"),wait_until="domcontentloaded")
                try:
                    await page.wait_for_function("""() => {
                        const v=document.querySelector('video');
                        return v?.currentTime > 0.6 && v.videoWidth > 0 && v.webkitAudioDecodedByteCount > 0;
                    }""", timeout=15_000)
                except Exception:
                    print("Alternate audio diagnostic:",page.url,await page.locator("body").inner_text(),alternate_reads,page_errors,await page.evaluate("""()=>Array.from(document.querySelectorAll('video'),v=>({time:v.currentTime,src:v.currentSrc,width:v.videoWidth,ready:v.readyState,error:v.error?.code,audio:v.webkitAudioDecodedByteCount}))"""),flush=True)
                    raise
                assert await page.evaluate("document.querySelector('video').currentSrc.startsWith('blob:')")
                assert "english.m3u8" in alternate_reads, alternate_reads
                # The two synthetic renditions carry distinct tones. Verify
                # what the media element actually outputs, not just downloads.
                await page.evaluate("""async () => {
                    const el = document.querySelector('video');
                    const audio = new AudioContext();
                    const input = audio.createMediaElementSource(el);
                    const analyser = audio.createAnalyser();
                    analyser.fftSize = 4096;
                    analyser.smoothingTimeConstant = 0;
                    input.connect(analyser);
                    analyser.connect(audio.destination);
                    await audio.resume();
                    window.fixtureAudio = {audio, analyser};
                    window.fixturePeak = () => {
                        const data = new Float32Array(analyser.frequencyBinCount);
                        analyser.getFloatFrequencyData(data);
                        let max = -Infinity, index = 0;
                        for (let i = 1; i < data.length; i++) {
                            if (data[i] > max) { max = data[i]; index = i; }
                        }
                        return max > -65 ? index * audio.sampleRate / analyser.fftSize : 0;
                    };
                }""")
                await page.wait_for_function("Math.abs(window.fixturePeak()-440)<30",timeout=8000)
                before=await page.evaluate("document.querySelector('video').currentTime")
                await page.mouse.move(400, 500)
                try:
                    await page.locator('button[data-name="audio"]:visible').first.click(timeout=5000,force=True)
                except Exception:
                    print("Audio control diagnostic:",page.url,alternate_reads,await page.locator("body").inner_text(),await page.evaluate("()=>Array.from(document.querySelectorAll('button'),b=>[b.getAttribute('data-name'),b.getAttribute('aria-label')]).filter(x=>x[0]||x[1])"),flush=True)
                    raise
                await page.locator('[data-ui="player-menu-item"]').filter(has_text="Português").click(timeout=5000)
                await poll(lambda: "portuguese.m3u8" in alternate_reads, 12)
                await poll(lambda: any(n.startswith("portuguese") and n.endswith(".ts") for n in alternate_reads), 12)
                await page.wait_for_function("(before)=>document.querySelector('video')?.currentTime > before+2", arg=before, timeout=15_000)
                await page.wait_for_function("Math.abs(window.fixturePeak()-880)<30",timeout=10000)
                audio=await page.evaluate("document.querySelector('video').webkitAudioDecodedByteCount")
                assert audio > 0
                peak=await page.evaluate("window.fixturePeak()")
                print("Verified alternate audio: real HLS video, AAC decode and audible signal changed from 440 Hz to",round(peak,1),"Hz via the audio menu.",flush=True)
                await page.evaluate("window.fixtureAudio.audio.close()")
                await page.close()
                await browser.close()
                return
            if ranked_startup:
                for kind, capability, status in (("Episode", True, 503), ("Movie", True, 404), ("Movie", False, 429), ("Movie", False, 0)):
                    # Separate local preferences, history and cached title metadata
                    # for each case; the synthetic item ID is deliberately reused.
                    await context.close()
                    context = await browser.new_context()
                    await context.add_init_script(init_script)
                    ranked_kind = kind
                    ranked_capability = capability
                    ranked_status = status
                    ranked_reads.clear()
                    ranked_prepare.clear()
                    reports.clear()
                    page = await launch(f"#/item/{SERIES if kind=='Episode' else ITEM}")
                    failed_requests = []
                    page.on("requestfailed", lambda request: failed_requests.append(request.failure) if request.url.startswith(untrusted_origin + "/") else None)
                    availability = "ready" if capability else "native"
                    await page.locator(f'button[data-venaryo-automatic="{availability}"]').first.click(timeout=10_000)
                    try:
                        await poll(lambda: bool(events("next", "")), 15)
                        await page.wait_for_function("Array.from(document.querySelectorAll('video')).some(v => v.currentTime > .3 && v.videoWidth > 0 && v.getVideoPlaybackQuality().totalVideoFrames > 0 && v.webkitAudioDecodedByteCount > 0)", timeout=8_000)
                    except Exception:
                        print("Ranked fixture diagnostic:",kind,page.url,ranked_reads,ranked_prepare,[(k,b.get("MediaSourceId"),b.get("Event")) for k,b in reports],flush=True)
                        raise
                    assert all(path in ranked_reads for path in ("/media/invalid", "/media/slow", "/media/next")), ranked_reads
                    if status == 0:
                        assert "/media/untrusted" not in ranked_reads
                        assert any("ERR_CERT_AUTHORITY_INVALID" in (reason or "") for reason in failed_requests), failed_requests
                    assert ranked_prepare.count(True)==(1 if kind=="Movie" and capability else 0),ranked_prepare
                    assert parse_qs(urlsplit(page.url).fragment.split("?",1)[1])["source"]==[SOURCES["next"]]
                    print("Verified ranked startup:",kind,"mediated capability",capability,"first failure",status or "untrusted TLS","then HTTP 503, then decoded video and AAC",flush=True)
                    await page.close()
                await context.close()
                context = await browser.new_context()
                await context.add_init_script(init_script)
                ranked_reads.clear()
                ranked_status = 503
                page=await launch(play("invalid"))
                await poll(lambda:"/media/invalid" in ranked_reads)
                await page.wait_for_function("document.querySelector('video')?.error?.code === 4",timeout=10_000)
                await asyncio.sleep(2)
                assert "/media/next" not in ranked_reads and "/media/slow" not in ranked_reads
                await page.close()
                await browser.close()
                print("Verified explicit source stays named after terminal HTTP failure.",flush=True)
                return
            if prepared_stall:
                page = await launch(f"#/item/{ITEM}")
                await page.locator('button[data-venaryo-automatic="ready"]').first.click(timeout=10_000)
                await page.wait_for_function("document.querySelector('video')?.currentTime > 3.5", timeout=15_000)
                assert len(prepared_prepares) == 1 and not prepared_native_requests
                await poll(lambda: bool(prepared_native_requests), 35)
                await page.wait_for_function("""(source) => {
                    const v = document.querySelector('video');
                    if (!v?.currentSrc || v.currentTime < 5 || v.readyState < 2) return false;
                    const url = new URL(v.currentSrc);
                    return url.pathname.endsWith('/stream') && url.searchParams.get('MediaSourceId') === source;
                }""", arg=SOURCES["prepared"], timeout=20_000)
                at = await page.evaluate("document.querySelector('video').currentTime")
                await poll(lambda: len(prepared_releases) == 1)
                assert at < 12 and len(prepared_prepares) == 1
                await page.wait_for_function("(at)=>document.querySelector('video')?.currentTime > at+2",arg=at,timeout=10_000)
                print("Verified: silent prepared EVENT stall released its only grant and resumed native playback on the exact source at", round(at,2),flush=True)
                await page.close()
                await browser.close()
                return
            if managed_stall:
                page = await launch(play("header"))
                await page.wait_for_function("document.querySelector('video')?.currentTime > 0.3", timeout=20_000)
                await asyncio.wait_for(managed_blocked.wait(), 10)
                await page.wait_for_function("document.querySelector('video')?.currentTime > 3", timeout=15_000)
                await page.locator('button[data-name="play"][aria-label="Pause"]:visible').first.click(force=True)
                await page.wait_for_function("document.querySelector('video')?.paused")
                await asyncio.sleep(22)
                assert len(header_prepares) == 1 and not managed_releases
                await page.locator('button[data-name="play"][aria-label="Play"]:visible').first.click(force=True)
                await page.wait_for_function("document.querySelector('video')?.currentTime > 3.5", timeout=12_000)
                await poll(lambda: len(header_prepares) == 2, 40)
                await page.wait_for_function("document.querySelector('video')?.currentTime > 5", timeout=20_000)
                at = await page.evaluate("document.querySelector('video').currentTime")
                assert at < 12 and managed_releases == [0] and 1 in managed_manifest_reads, (at,managed_releases,managed_manifest_reads)
                assert not header_media_requests
                assert parse_qs(urlsplit(page.url).fragment.split("?",1)[1])["source"] == [SOURCES["header"]]
                await page.wait_for_function("(at)=>document.querySelector('video')?.currentTime > at+2",arg=at,timeout=10_000)
                assert len(header_prepares) == 2
                print("Verified: paused managed EVENT VOD did not reopen; stalled playback retired the old grant before opening one same-source grant and resumed at",round(at,2),flush=True)
                await page.close()
                await browser.close()
                return
            if prepared_recovery:
                for pause in (True, False):
                    await context.close()
                    context = await browser.new_context()
                    await context.add_init_script(init_script)
                    prepared_lease_fails = False
                    prepared_releases.clear()
                    prepared_native_requests.clear()
                    prepared_prepares.clear()
                    prepared_renewals.clear()
                    reports.clear()
                    page = await context.new_page()
                    await page.add_init_script("""(() => {
                      const timeout = window.setTimeout;
                      window.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 60_000 ? 500 : ms, ...args);
                    })()""")
                    await page.goto(origin + "/jellyfin/web/#/item/" + ITEM, wait_until="domcontentloaded")
                    await page.locator('button[data-venaryo-automatic="ready"]').first.click(timeout=10_000)
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 0.55", timeout=20_000)
                    await page.keyboard.press("]")
                    await page.wait_for_function("document.querySelector('video')?.playbackRate > 1")
                    rate = await page.evaluate("document.querySelector('video').playbackRate")
                    if pause:
                        await page.locator('button[data-name="play"][aria-label="Pause"]:visible').first.click(force=True)
                        await page.wait_for_function("document.querySelector('video')?.paused")
                    at = await page.evaluate("document.querySelector('video').currentTime")
                    assert len(prepared_prepares) == 1 and not prepared_native_requests, (
                        pause, prepared_prepares, prepared_native_requests, await page.evaluate(
                            "document.querySelector('video')?.currentSrc.startsWith('blob:')"
                        )
                    )
                    prepared_lease_fails = True
                    try:
                        await poll(lambda: bool(prepared_native_requests), 12)
                        await page.wait_for_function("""(source) => {
                          const v = document.querySelector('video');
                          if (!v?.currentSrc || v.readyState < 2 || v.currentTime <= 0.4) return false;
                          const url = new URL(v.currentSrc);
                          return url.pathname.endsWith('/stream') && url.searchParams.get('MediaSourceId') === source;
                        }""", arg=SOURCES["prepared"], timeout=12_000)
                    except Exception:
                        print("Recovery state:", pause, at, prepared_prepares, prepared_renewals, prepared_releases, prepared_native_requests,
                              await page.evaluate("""() => {
                                const v = document.querySelector('video');
                                return v && {path:v.currentSrc ? new URL(v.currentSrc).pathname : null, time:v.currentTime, paused:v.paused, ready:v.readyState, error:v.error?.code};
                              }"""), flush=True)
                        raise
                    resumed = await page.evaluate("document.querySelector('video').currentTime")
                    assert at - .3 <= resumed < at + 1.5, (at, resumed)
                    assert len(prepared_releases) == 1 and prepared_renewals.count(True) == 1
                    assert await page.evaluate("document.querySelector('video').playbackRate") == rate
                    def native_started():
                        return any(body.get("PlaySessionId") == "native-session"
                                   for body in events("prepared", kind=""))
                    if pause:
                        assert await page.evaluate("document.querySelector('video').paused")
                        await asyncio.sleep(.8)
                        assert abs(await page.evaluate("document.querySelector('video').currentTime") - resumed) < .15
                        assert not native_started(), "Paused frame must not report a new playback start"
                        await page.locator('button[data-name="play"][aria-label="Play"]:visible').first.click(force=True)
                    await page.wait_for_function("(at) => document.querySelector('video')?.currentTime > at + .3", arg=resumed, timeout=10_000)
                    await poll(native_started)
                    print("Verified prepared lease recovery:", "paused" if pause else "playing", round(at, 2), "to", round(resumed, 2), flush=True)
                    await page.close()
                await browser.close()
                return
            if discovery_progress:
                page = await context.new_page()
                await page.add_init_script("localStorage.setItem('aiostreams-web-skip-versions', 'false')")
                await page.goto(origin + "/jellyfin/web/#/item/" + ITEM, wait_until="domcontentloaded")
                await page.locator('button[data-name="play"]').first.click(timeout=10_000)
                indicator = page.locator('[data-ui="discovery-progress"]')
                versions = page.locator('[data-ui="versions-list"]')
                try:
                    await indicator.wait_for(timeout=10_000)
                    assert "1" in await indicator.inner_text() and "3" in await indicator.inner_text()
                    assert await versions.get_by_text("native", exact=False).count() == 0
                    assert len(progress_requests) == 1
                finally:
                    progress_release.set()
                await versions.get_by_text("native", exact=False).first.wait_for(timeout=10_000)
                await indicator.wait_for(state="hidden")
                assert len(progress_requests) == 1
                await page.close()
                await browser.close()
                print("Verified: actual compiled version picker rendered real progress before final sources, using a single request.")
                return
            if discovery_retry:
                page = await context.new_page()
                await page.add_init_script("""(() => {
                    localStorage.setItem('aiostreams-web-skip-versions', 'false');
                })()""")
                await page.goto(origin + "/jellyfin/web/#/item/" + ITEM, wait_until="domcontentloaded")
                await page.locator('button[data-name="play"]').first.click(timeout=10_000)
                versions = page.locator('[data-ui="versions-list"]')
                await versions.get_by_text("No versions were found.").wait_for(timeout=15_000)
                await poll(lambda: any(r.get("Refresh") is True for r in discovery_requests), 15)
                await versions.get_by_text("native", exact=False).first.wait_for(timeout=10_000)
                assert sum(r.get("Refresh") is True for r in discovery_requests) == 1
                assert all(r.get("VenaryoDiscoveryStatus") is True for r in discovery_requests if r.get("Refresh"))
                await page.close()
                discovery_requests.clear()
                discovery_still_empty = True
                page = await context.new_page()
                await page.add_init_script("""localStorage.setItem('aiostreams-web-skip-versions', 'false')""")
                await page.goto(origin + "/jellyfin/web/#/item/" + ITEM, wait_until="domcontentloaded")
                await page.locator('button[data-name="play"]').first.click(timeout=10_000)
                await page.locator('[data-ui="versions-list"]').get_by_text("No versions were found.").wait_for(timeout=15_000)
                await poll(lambda: any(r.get("Refresh") is True for r in discovery_requests), 15)
                await asyncio.sleep(11)
                assert sum(r.get("Refresh") is True for r in discovery_requests) == 1
                await page.close()
                await browser.close()
                print("Verified: empty transient version list recovered once; persistent empty result did not poll.")
                return

            if persistent_stall:
                try:
                    page = await launch(f"#/play/{ITEM}")
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 0.3", timeout=20_000)
                    await poll(lambda: len(stall_manifests) == 2, 35)
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 5",timeout=15_000)
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 7",timeout=10_000)
                    assert not alternate_requests
                    await asyncio.sleep(3)
                    before=await page.evaluate("document.querySelector('video').currentTime")
                    await asyncio.sleep(2)
                    after=await page.evaluate("document.querySelector('video').currentTime")
                    assert abs(after-before)<.1 and 7<=after<=8.2,(before,after)
                    await poll(lambda: bool(alternate_requests),30)
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 8.5 && document.querySelector('video').currentSrc.endsWith('/alternate.mp4')",timeout=20_000)
                    assert parse_qs(urlsplit(page.url).fragment.split("?",1)[1])["source"]==[SOURCES["next"]],page.url
                    assert len(stall_manifests)==2
                    resumed=await page.evaluate("document.querySelector('video').currentTime")
                    assert resumed<16,resumed
                    print("Verified: two genuine stalls, one reopen, then one ordered MP4 alternate; stalled position",round(after,2),"resumed",round(resumed,2),flush=True)
                    await page.close()
                    # Explicit choice must stay on the stalled HLS. A second
                    # observation presents a retry, not an alternate request.
                    stall_manifests.clear()
                    stall_requests.clear()
                    alternate_requests.clear()
                    stall_release.clear()
                    stall_blocked.clear()
                    page=await launch(play("stall"))
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 0.3",timeout=20_000)
                    await poll(lambda: len(stall_manifests)==2,35)
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 7",timeout=15_000)
                    await page.get_by_text("Playback failed",exact=False).first.wait_for(timeout=35_000)
                    assert not alternate_requests and len(stall_manifests)==2
                    assert parse_qs(urlsplit(page.url).fragment.split("?",1)[1])["source"]==[SOURCES["stall"]]
                    await page.close()
                    print("Verified: explicit HLS choice stayed on the selected source after persistent stall.",flush=True)
                finally:
                    stall_release.set()
                    await browser.close()
                return
            if progress_watchdog:
                try:
                    page = await launch(play("stall"))
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 0.3", timeout=20_000)
                    try:
                        await asyncio.wait_for(stall_blocked.wait(), 15)
                    except TimeoutError:
                        raise AssertionError((stall_manifests, stall_requests, await page.evaluate("({src:document.querySelector('video')?.currentSrc,time:document.querySelector('video')?.currentTime,duration:document.querySelector('video')?.duration,paused:document.querySelector('video')?.paused})")))
                    # Real decoded frames, then a real segment starvation. Pause
                    # before the timeout and ensure no hidden reopen occurs.
                    await page.evaluate("document.querySelector('video').pause()")
                    await asyncio.sleep(22)
                    assert len(stall_manifests) == 1, stall_manifests
                    assert await page.evaluate("document.querySelector('video').paused")
                    stall_release.set()
                    await page.evaluate("document.querySelector('video').play()")
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 5.5", timeout=12_000)
                    assert len(stall_manifests) == 1
                    await page.close()
                    stall_manifests.clear()
                    stall_requests.clear()
                    stall_release.clear()
                    stall_blocked.clear()
                    page = await launch(play("stall"))
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 0.3", timeout=20_000)
                    try:
                        await asyncio.wait_for(stall_blocked.wait(), 15)
                    except TimeoutError:
                        raise AssertionError((stall_manifests, stall_requests, await page.evaluate("({src:document.querySelector('video')?.currentSrc,time:document.querySelector('video')?.currentTime,duration:document.querySelector('video')?.duration,paused:document.querySelector('video')?.paused})")))
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 3", timeout=10_000)
                    # Time remains stationary at the buffered edge, without
                    # injecting fake media events or changing the production timeout.
                    await asyncio.sleep(3)
                    before = await page.evaluate("document.querySelector('video').currentTime")
                    await asyncio.sleep(2)
                    after = await page.evaluate("document.querySelector('video').currentTime")
                    assert abs(after-before) < 0.1 and 3 <= after <= 4.2, (before,after)
                    assert len(stall_manifests) == 1
                    await poll(lambda: len(stall_manifests) == 2, 25)
                    await page.wait_for_function("document.querySelector('video')?.currentTime > 5.5", timeout=15_000)
                    assert len(stall_manifests) == 2
                    assert parse_qs(urlsplit(page.url).fragment.split("?",1)[1])["source"] == [SOURCES["stall"]],page.url
                    reopened = [int(name[3:-3]) for generation,name in stall_requests if generation == 2]
                    assert reopened and reopened[0] >= 2, reopened
                    print("Recovered media clock and first new fragment:", round(after,2),reopened[0])
                    await page.close()
                    print("Verified: paused real VOD was not reopened; a genuine segment stall reopened the same source once and resumed past the stalled position.")
                finally:
                    stall_release.set()
                    await browser.close()
                return
            if running_renewal:
                page = await launch(play("retry"))
                await page.wait_for_function("document.querySelector('video')?.currentTime > 0.55", timeout=20_000)
                await page.keyboard.press("]")
                await page.wait_for_function("document.querySelector('video')?.playbackRate > 1")
                rate = await page.evaluate("document.querySelector('video').playbackRate")
                if not await page.evaluate("Array.from(document.querySelector('video').textTracks).some(t=>t.mode==='showing')"):
                    await page.keyboard.press("c")
                await page.wait_for_function("Array.from(document.querySelector('video').textTracks).some(t=>t.mode==='showing')")
                await page.wait_for_function("document.querySelector('video')?.currentTime > 3.2", timeout=10_000)
                before = await page.evaluate("document.querySelector('video').currentTime")
                renewal_expire.set()
                await poll(lambda: bool(renewal_requests), 25)
                await poll(lambda: "fresh" in renewal_manifest, 15)
                await page.wait_for_function("document.querySelector('video')?.currentTime > 5.5", timeout=20_000)
                after = await page.evaluate("document.querySelector('video').currentTime")
                assert renewal_requests == [SOURCES["retry"]] and renewal_denied and renewal_fresh_segments
                # hls.js may prefetch the first segment on a new media element.
                # The first actual playing report must remain near the failed clock,
                # rather than waiting for a replay from zero to cross the threshold.
                await poll(lambda: any(r.get("PlaySessionId") == "renewal-fresh" for r in events("retry", kind="")))
                starts = [r["PositionTicks"]/10_000_000 for r in events("retry", kind="") if r.get("PlaySessionId") == "renewal-fresh"]
                assert len(starts) == 1 and before-.4 <= starts[0] <= before+1.5, (before, starts)
                assert any(segment >= 3 for segment in renewal_fresh_segments)
                assert await page.evaluate("document.querySelector('video').playbackRate") == rate
                await page.wait_for_function("Array.from(document.querySelector('video').textTracks).some(t=>t.mode==='showing')")
                await page.wait_for_function("(at)=>document.querySelector('video')?.currentTime > at+2",arg=after,timeout=10_000)
                assert len(renewal_requests)==1
                print("Verified: genuine HLS fragment 403; exact new descriptor, rate",rate,"subtitle restored; before",round(before,2),"resumed",round(starts[0],2),"after",round(after,2),flush=True)
                await page.close()
                await browser.close()
                return
            if named_retry:
                page = await launch(play("retry") + "&start=1200")
                await page.wait_for_function("document.querySelector('video')?.currentTime > 1.3", timeout=20_000)
                await poll(lambda: events("retry", event="started"))
                assert len(retry_named_requests) == 2, retry_named_requests
                assert retry_renewal_flags == [False, True], retry_renewal_flags
                assert "retry" in retry_media_requests and "retry-fresh" in retry_media_requests
                assert await page.evaluate("document.querySelector('video').currentSrc.endsWith('/retry-fresh')")
                assert len(events("retry", event="failed")) == 1
                assert events("retry", event="started")[0]["PlaySessionId"] == "retry-session-2"
                await page.close()
                # A previously working episode retains the same offered ID
                # while its upstream locator expires between playback sessions.
                retry_expiry_case = True
                retry_named_requests.clear()
                retry_renewal_flags.clear()
                retry_media_requests.clear()
                reports.clear()
                await context.close()
                context = await browser.new_context()
                await context.add_init_script(init_script)
                page = await launch(play("retry"))
                await page.wait_for_function("document.querySelector('video')?.currentTime > 1", timeout=15000)
                assert retry_named_requests == [SOURCES["retry"]]
                assert await page.evaluate("document.querySelector('video').currentSrc.endsWith('/retry')")
                at_ms = round(await page.evaluate("document.querySelector('video').currentTime") * 1000)
                await page.close()
                retry_expired = True
                retry_named_requests.clear()
                retry_renewal_flags.clear()
                retry_media_requests.clear()
                reports.clear()
                page = await launch(play("retry") + "&start=" + str(at_ms))
                await poll(lambda: bool(retry_denied),15)
                await page.wait_for_function("(at)=>document.querySelector('video')?.currentSrc.endsWith('/retry-fresh') && document.querySelector('video').currentTime > at/1000+.25",arg=at_ms,timeout=20000)
                await poll(lambda: any(r.get("PlaySessionId")=="retry-session-2" for r in events("retry",kind="")))
                starts = [r["PositionTicks"]/10000 for r in events("retry",kind="") if r.get("PlaySessionId")=="retry-session-2"]
                assert len(starts)==1 and at_ms-400 <= starts[0] <= at_ms+1500, (at_ms,starts)
                assert retry_renewal_flags == [False, True]
                assert parse_qs(urlsplit(page.url).fragment.split("?",1)[1])["source"]==[SOURCES["retry"]]
                print("Verified previously playable episode: old descriptor returned real 403; same source renewed and resumed at",at_ms,"ms; start report",round(starts[0]),"ms.",flush=True)
                await page.close()
                retry_expiry_case = False
                retry_permanent = True
                retry_named_requests.clear()
                retry_media_requests.clear()
                reports.clear()
                page = await launch(play("retry"))
                await poll(lambda: len(events("retry", event="failed")) == 2, 20)
                await asyncio.sleep(2)
                assert len(retry_named_requests) == 2, retry_named_requests
                assert not events("retry", event="started")
                assert await page.get_by_text("Playback failed", exact=False).count() > 0
                await page.close()
                await browser.close()
                print("Verified: one new named PlaybackInfo recovered transient startup failure with unchanged source and original seek; a persistent failure did not loop.")
                return

            if optional_subtitle_off:
                page = await launch(play("header"))
                await page.wait_for_function("document.querySelector('video')?.currentTime > 0.2", timeout=20_000)
                assert len(header_prepares) == 1
                assert header_prepares[0]["DeviceProfile"]["VenaryoOptionalSubtitlesOff"] is True
                assert header_prepares[0]["SubtitleStreamIndex"] == -1
                assert header_segment_requests and not header_media_requests
                await page.close()
                await browser.close()
                print("Verified: explicit subtitles-off preference admitted optional SubRip and managed playback advanced.")
                return

            page = await context.new_page()
            async with page.expect_response(lambda r: r.url.endswith('/System/Info') and r.status == 200, timeout=10_000):
                await page.goto(origin + "/jellyfin/web/#/item/" + ITEM, wait_until="domcontentloaded")
            await page.locator('button[data-venaryo-automatic="ready"]').first.click(timeout=10_000)
            await poll(lambda: events("prepared", event="fallback"), 35)
            observed, = events("prepared", event="fallback")
            assert observed["PlaySessionId"] == SESSION != GRANT
            assert observed["Reason"] == "hls-network" and observed["HttpStatus"] == 503
            await poll(lambda: events("native", event="started"))
            await page.close()

            page = await context.new_page()
            await page.add_init_script("""(() => {
              // Accelerate only this scenario's lease interval, not manifest
              // delivery or the startup watchdog.
              const originalTimeout = window.setTimeout;
              window.setTimeout = (fn, ms, ...a) => originalTimeout(fn, ms === 60_000 ? 500 : ms, ...a);
            })()""")
            await page.goto(origin + "/jellyfin/web/" + play("named"), wait_until="domcontentloaded")
            await poll(lambda: events("named", event="failed"))
            terminal, = events("named", event="failed")
            assert terminal["Reason"] == "hls-lease-renewal-failed" and "HttpStatus" not in terminal
            assert named_renewals and not events("named", "") and not events("named", event="fallback")
            await page.close()

            page = await launch(play("relay"))
            await page.wait_for_function("document.querySelector('video')?.currentTime > 0.2", timeout=20_000)
            assert relay_native_reads and relay_reads and len(relay_prepares) == 1
            assert (await page.evaluate("document.querySelector('video').currentSrc")).endswith("/source.mp4")
            await page.close()

            page = await launch(play("header"))
            await page.wait_for_function("document.querySelector('video')?.currentTime > 0.2", timeout=20_000)
            assert header_list_requests and all(header_list_requests)
            assert len(header_prepares) == 1
            assert header_segment_requests and not header_media_requests
            await page.close()

            header_failure_list = True
            page = await launch(play("headerbad"))
            await page.wait_for_function("document.querySelector('video')?.currentTime > 0.2", timeout=25_000)
            assert len(failed_header_prepares) == 1 and len(header_prepares) == 2
            assert not header_media_requests
            await page.close()
            header_failure_list = False

            header_growing = True
            page = await context.new_page()
            await page.add_init_script("""document.addEventListener('playing', (event) => {
                if (event.target instanceof HTMLVideoElement && window.firstPlayingTime === undefined)
                    window.firstPlayingTime = event.target.currentTime;
            }, true);""")
            await page.goto(origin + "/jellyfin/web/" + play("header") + "&start=2200", wait_until="domcontentloaded")
            await page.wait_for_function("typeof window.firstPlayingTime === 'number'", timeout=20_000)
            assert await page.evaluate("window.firstPlayingTime") >= 2.0
            assert growing_manifest_requests >= 2
            assert not header_media_requests
            await page.close()
            header_growing = False

            start = asyncio.get_running_loop().time()
            page = await launch(play("slow"))
            await poll(lambda: events("slow", event="delayed"), 40)
            await page.get_by_role("status").filter(has_text="taking longer").wait_for(timeout=2_000)
            await asyncio.sleep(max(0, start + 35 - asyncio.get_running_loop().time()))
            available.set()
            await poll(lambda: events("slow", event="started"))
            await page.wait_for_function("document.querySelector('video')?.currentTime > 0", timeout=5_000)
            seen = events("slow")
            assert [r["Event"] for r in seen] == ["delayed", "started"]
            assert len({r["AttemptId"] for r in seen}) == 1
            await page.close()

            page = await launch(play("invalid"))
            await poll(lambda: events("invalid", event="failed"))
            invalid, = events("invalid", event="failed")
            assert invalid["Reason"] == "native-source-unusable" and "HttpStatus" not in invalid
            assert not events("invalid", "") and not events("invalid", "/Stopped")
            await page.close()

            page = await launch(play("switch"))
            await poll(lambda: events("switch", "/Attempt"))
            await page.evaluate("(target) => location.hash = target", play("next"))
            await poll(lambda: events("next", event="started") and events("switch", event="closed"))
            await asyncio.sleep(31)
            assert not events("switch", event="delayed")
            await page.close()

            page = await launch(play("offline"))
            await poll(lambda: events("offline", "/Attempt") and events("offline", ""))
            await asyncio.sleep(2.5)
            assert await page.evaluate("window.testOfflineProbes") == 0
            await browser.close()
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--optional-subtitle-off", action="store_true", help="Run the focused optional SubRip preference scenario only")
    parser.add_argument("--named-retry", action="store_true", help="Run the focused transient startup retry scenario only")
    parser.add_argument("--discovery-retry", action="store_true", help="Run the focused empty version list recovery scenario")
    parser.add_argument("--discovery-progress", action="store_true", help="Run negotiated version discovery progress scenario")
    parser.add_argument("--progress-watchdog", action="store_true", help="Run real VOD stall and pause recovery scenario")
    parser.add_argument("--persistent-stall", action="store_true", help="Run persistent-stall alternate and manual-choice scenarios")
    parser.add_argument("--prepared-recovery", action="store_true", help="Run active prepared HLS lease failure with paused and playing intent")
    parser.add_argument("--managed-stall", action="store_true", help="Run growing managed VOD stall and single-slot recovery")
    parser.add_argument("--prepared-stall", action="store_true", help="Run silent prepared VOD stall to same-source native recovery")
    parser.add_argument("--running-renewal", action="store_true", help="Run exact HLS descriptor renewal during playback")
    parser.add_argument("--ranked-startup", action="store_true", help="Run ranked native movie/episode startup failure and explicit-source isolation")
    parser.add_argument("--alternate-audio", action="store_true", help="Exercise real HLS alternate audio playback and track switching")
    parser.add_argument("--audio-evidence", action="store_true", help="Verify browser audio diagnostics against genuine video-only, silent AAC and audible AAC")
    parser.add_argument("--audio-repair", action="store_true", help="Run browser decoder-loss handoff with real synthetic media and a fixture API")
    parser.add_argument("--audio-repair-surround", action="store_true", help="Exercise the same handoff with MP4 AC-3 5.1 converted to six-channel AAC")
    args = parser.parse_args()
    if args.audio_repair_surround:
        args.audio_repair = True
    with TemporaryDirectory() as temp:
        tmp = Path(temp)
        clip = tmp / "clip.mp4"
        subprocess.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=size=96x64:rate=12",
            "-t", "4", "-c:v", "libx264", "-g", "12", "-keyint_min", "12", "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(clip),
        ], check=True)
        subprocess.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(clip),
            "-c", "copy", "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod",
            "-hls_segment_filename", str(tmp / "header%d.ts"), str(tmp / "header.m3u8"),
        ], check=True)
        if args.progress_watchdog or args.persistent_stall or args.managed_stall or args.prepared_stall or args.running_renewal:
            subprocess.run([
                "ffmpeg","-hide_banner","-loglevel","error","-f","lavfi","-i","testsrc2=size=160x96:rate=12",
                "-t","40","-c:v","libx264","-g","12","-keyint_min","12","-sc_threshold","0",
                "-pix_fmt","yuv420p","-f","hls","-hls_time","1","-hls_playlist_type","vod",
                "-hls_segment_filename",str(tmp / "seg%d.ts"),str(tmp / "stall.m3u8"),
            ],check=True)
        if args.persistent_stall or args.prepared_stall:
            subprocess.run(["ffmpeg","-v","error","-i",str(tmp/"stall.m3u8"),"-c","copy","-movflags","+faststart",str(tmp/"alternate.mp4")],check=True)
        if args.ranked_startup:
            subprocess.run([
                "ffmpeg","-v","error","-f","lavfi","-i","testsrc2=size=160x96:rate=12",
                "-f","lavfi","-i","sine=frequency=440:sample_rate=48000","-t","4",
                "-c:v","libx264","-pix_fmt","yuv420p","-g","12","-c:a","aac","-b:a","96k",
                "-movflags","+faststart",str(tmp/"ranked-av.mp4"),
            ],check=True)
        if args.audio_evidence:
            for name, sound in (("absent",None),("quiet","anullsrc=channel_layout=stereo:sample_rate=48000"),("tone","sine=frequency=440:sample_rate=48000")):
                audio_input=["-f","lavfi","-i",sound] if sound else []
                audio_codec=["-c:a","aac","-b:a","96k"] if sound else ["-an"]
                subprocess.run(["ffmpeg","-v","error","-f","lavfi","-i","testsrc2=size=160x96:rate=12",*audio_input,"-t","10","-c:v","libx264","-g","12","-pix_fmt","yuv420p",*audio_codec,"-movflags","+faststart",str(tmp/(name+".mp4"))],check=True)
        if args.audio_repair:
            surround = args.audio_repair_surround
            original = tmp / ("original-ac3.mp4" if surround else "original-eac3.mkv")
            sound = ("aevalsrc=0.05*sin(2*PI*440*t)|0.05*sin(2*PI*480*t)|0.05*sin(2*PI*520*t)|0.05*sin(2*PI*60*t)|0.05*sin(2*PI*600*t)|0.05*sin(2*PI*640*t):s=48000:c=5.1(side)"
                     if surround else "sine=frequency=440:sample_rate=48000")
            subprocess.run(["ffmpeg","-v","error","-f","lavfi","-i","testsrc2=size=160x96:rate=24",
                            "-f","lavfi","-i",sound,"-t","40",
                            "-c:v","libx264","-g","24","-sc_threshold","0","-pix_fmt","yuv420p",
                            "-c:a","ac3" if surround else "eac3","-b:a","384k" if surround else "192k",
                            *(["-movflags","+faststart"] if surround else []),str(original)],check=True)
            audio_options = (["-af","pan=5.1|FL=FL|FR=FR|FC=FC|LFE=LFE|BL=SL|BR=SR","-profile:a","aac_low","-b:a","384k"]
                             if surround else ["-b:a","96k"])
            subprocess.run(["ffmpeg","-v","error","-i",str(original),"-c:v","copy","-c:a","aac",*audio_options,
                            "-f","hls","-hls_time","1","-hls_playlist_type","vod","-hls_segment_filename",str(tmp/"repair%d.ts"),str(tmp/"repair.m3u8")],check=True)
            if surround:
                import json
                audio = json.loads(subprocess.check_output(["ffprobe","-v","error","-select_streams","a:0","-show_entries","stream=codec_name,channels,channel_layout","-of","json",str(tmp/"repair.m3u8")]))["streams"][0]
                assert audio == {"codec_name":"aac","channels":6,"channel_layout":"5.1"}
            subprocess.run(["ffmpeg","-v","error","-i",str(original),"-c:v","copy","-c:a","aac",*audio_options,"-movflags","+faststart",str(tmp/"tone.mp4")],check=True)
            # Model the browser-visible picture-only representation. The real HLS
            # fixture above contains the exact copied H.264 and converted AAC.
            subprocess.run(["ffmpeg","-v","error","-i",str(original),"-c:v","copy","-an","-movflags","+faststart",str(tmp/"repair.mp4")],check=True)
        if args.alternate_audio:
            for track, frequency in (("picture", None), ("english", 440), ("portuguese", 880)):
                inputs = ["-f","lavfi","-i","testsrc2=size=160x96:rate=12"] if frequency is None else ["-f","lavfi","-i",f"sine=frequency={frequency}:sample_rate=48000"]
                codec = ["-c:v","libx264","-profile:v","high","-level:v","3.0","-g","12","-keyint_min","12","-sc_threshold","0","-pix_fmt","yuv420p","-an"] if frequency is None else ["-c:a","aac","-b:a","96k","-vn"]
                subprocess.run(["ffmpeg","-v","error",*inputs,"-t","20",*codec,"-f","hls","-hls_time","1","-hls_playlist_type","vod","-hls_segment_filename",str(tmp/(track+"%d.ts")),str(tmp/(track+".m3u8"))],check=True)
            (tmp/"master.m3u8").write_text(
                '#EXTM3U\n#EXT-X-VERSION:3\n'
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="english.m3u8"\n'
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",NAME="Português",LANGUAGE="pt-BR",DEFAULT=NO,AUTOSELECT=YES,URI="portuguese.m3u8"\n'
                '#EXT-X-STREAM-INF:BANDWIDTH=350000,CODECS="avc1.64001e,mp4a.40.2",RESOLUTION=160x96,AUDIO="sound"\npicture.m3u8\n',
                encoding="utf-8")
        tls, pin = synthetic_tls(tmp)
        asyncio.run(verify(clip, tls, pin, args.optional_subtitle_off, args.named_retry, args.discovery_retry, args.discovery_progress, args.progress_watchdog or args.persistent_stall, args.persistent_stall, args.prepared_recovery, args.managed_stall, args.prepared_stall, args.running_renewal, args.ranked_startup, args.alternate_audio, args.audio_evidence, args.audio_repair, args.audio_repair_surround))
    if not args.optional_subtitle_off and not args.named_retry and not args.discovery_retry and not args.discovery_progress and not args.progress_watchdog and not args.persistent_stall and not args.prepared_recovery and not args.managed_stall and not args.prepared_stall and not args.running_renewal and not args.ranked_startup and not args.alternate_audio and not args.audio_evidence and not args.audio_repair:
        print("Verified: HTTPS original-byte relay advanced without conversion; header-dependent exact managed HLS advanced, resumed after EVENT growth and recovered to the next version without native source access; automatic HLS fallback and named lease failure were distinct; 35s source recovered; invalid media, source switch and optional outage behaved as expected.")
