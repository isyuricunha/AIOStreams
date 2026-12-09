"""Validate the compiled public page and authenticated app handoff in Chromium.

Uses local fixture metadata and a simulated Jellyfin account/PIN flow; no
provider credentials, real accounts, or streams are used.
"""
import asyncio
import json
import os
from pathlib import Path
import subprocess
from aiohttp import web
from playwright.async_api import async_playwright

DIST = Path("packages/web/dist").resolve()
ITEM = "a111010000000207e5ffffffff000000"
MOVIE = {"Id": ITEM, "Type": "Movie", "Name": "Public fixture",
         "ProviderIds": {"Imdb": "tt0133093"}, "Overview": "A fixture synopsis.",
         "RunTimeTicks": 40000000, "MediaType": "Video", "UserData": {},
         "MediaStreams": [], "Genres": ["Drama"], "People": []}
ADMIN = {"Id": "a" * 32, "Name": "Admin fixture", "Configuration": {}, "Policy": {}}
PROFILE = {"Id": "b" * 32, "Name": "PIN fixture", "Configuration": {}, "Policy": {}}
MOVIE_URL = "/title/movie/tt0133093"

async def main():
    origin = ""
    authorized = False
    protected_reads = []
    public_reads = []
    tokens = []
    page_source = ""
    csp = ""
    async def handler(req):
        nonlocal authorized
        path = req.path.removeprefix("/jellyfin")
        if req.path == MOVIE_URL:
            public_reads.append(req.path)
            return web.Response(text=page_source, content_type="text/html", headers={
                "Content-Security-Policy": csp, "Referrer-Policy": "no-referrer"})
        if req.path.startswith("/jellyfin-web/"):
            asset = (DIST / req.path.removeprefix("/jellyfin-web/")).resolve()
            if asset.is_relative_to(DIST) and asset.is_file():
                return web.FileResponse(asset)
            raise web.HTTPNotFound()
        if path == "/web/":
            return web.FileResponse(DIST / "index.html")
        if path == "/System/Info/Public":
            return web.json_response({"Id": "server", "ServerName": "Fixture", "Version": "10.10.0",
                "aiostreams": {"features": {"configSignIn": 1, "publicTitlePages": 1},
                               "publicTitleOrigin": origin}})
        if path == "/Users/AuthenticateByName":
            body = await req.json()
            assert body["Username"] == "fixture-account" and body["Pw"] == "fixture-pass"
            return web.json_response({"ServerId": "server", "User": ADMIN, "AccessToken": "fixture-admin-token"})
        if path == "/AIOStreams/Users":
            return web.json_response([{"user": ADMIN, "avatar": None, "needs": None},
                                      {"user": PROFILE, "avatar": None, "needs": "pin"}])
        if path == "/AIOStreams/Token":
            body = await req.json()
            tokens.append(body)
            if body.get("UserId") != PROFILE["Id"] or body.get("Pw") != "1234":
                raise web.HTTPForbidden()
            authorized = True
            return web.json_response({"ServerId": "server", "User": PROFILE, "AccessToken": "fixture-profile-token"})
        if path == "/Users/Me":
            if not authorized:
                raise web.HTTPUnauthorized()
            return web.json_response(PROFILE)
        if path == "/System/Info":
            return web.json_response({})
        if path.endswith("/PlaybackInfo"):
            raise AssertionError("Opening the title must not start playback")
        if path.endswith("/Items") and req.query.get("Ids") == ITEM or path.endswith("/Items/" + ITEM):
            protected_reads.append((authorized, req.headers.get("Authorization", "")))
            if not authorized:
                raise web.HTTPUnauthorized()
            if path.endswith("/Items"):
                return web.json_response({"Items": [MOVIE], "TotalRecordCount": 1})
            return web.json_response(MOVIE)
        return web.json_response({"Items": [], "TotalRecordCount": 0})

    app = web.Application()
    app.router.add_route("*", "/{path:.*}", handler)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    try:
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        origin = "http://127.0.0.1:" + str(runner.addresses[0][1])
        rendered = subprocess.check_output(["node", "--input-type=module", "-e", """
import { renderTitle, publicTitleCsp } from './packages/server/dist/routes/public-title/page.js';
const [origin, item] = process.argv.slice(1);
const title = {key:{kind:'movie',id:'tt0133093'},title:'Public fixture',
description:'A fixture synopsis.',year:'1999',rating:'8.7',genres:['Drama'],
cast:['Fixture Actor'],poster:'https://images.metahub.space/poster/small/tt0133093/img',
background:'https://images.metahub.space/background/medium/tt0133093/img',
episodes:[],truncated:false};
console.log(JSON.stringify({html:renderTitle(title,origin+'/title/movie/tt0133093',item),csp:publicTitleCsp}));
""", origin, ITEM], text=True)
        result = json.loads(rendered)
        page_source, csp = result["html"], result["csp"]
        async with async_playwright() as p:
            browser = await p.chromium.launch(executable_path=os.environ.get("CHROME"))
            context = await browser.new_context(viewport={"width": 390, "height": 844})
            await context.add_init_script("""
Object.defineProperty(navigator, 'share', {value:undefined, configurable:true});
Object.defineProperty(navigator, 'clipboard', {value:{writeText:async text=>{window.copiedText=text}}, configurable:true});
""")
            await context.route("https://images.metahub.space/**", lambda route:
                route.fulfill(content_type="image/svg+xml", body='<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="#393e51"/></svg>'))
            page = await context.new_page()
            await page.goto(origin + MOVIE_URL)
            await page.get_by_role("heading", name="Public fixture").wait_for()
            assert await page.locator('meta[property="og:url"]').get_attribute("content") == origin + MOVIE_URL
            assert await page.locator('meta[property="og:image"]').count() == 1
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            assert protected_reads == []
            await page.get_by_role("button", name="Compartilhar").click()
            await page.get_by_text("Link copiado.").wait_for()
            assert await page.evaluate("window.copiedText") == origin + MOVIE_URL
            await page.set_viewport_size({"width": 1440, "height": 900})
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            await page.get_by_role("link", name="Entrar para assistir").click()
            await page.locator('input[autocomplete="username"]').fill("fixture-account", timeout=15_000)
            await page.locator('input[type="password"]').first.fill("fixture-pass")
            await page.locator('form[data-ui="auth-card"] button[type="submit"]').click()
            await page.locator('[data-ui="user-picker-user"]').filter(has_text="PIN fixture").click(timeout=15_000)
            await page.locator('input[inputmode="numeric"]').fill("1234")
            assert not protected_reads
            await page.locator('form button[type="submit"]').click()
            await page.wait_for_function("(id) => location.hash === '#/item/' + id && !location.search.includes('venaryoTitle')", arg=ITEM, timeout=15_000)
            await page.locator('[data-ui="item-page"][data-type="Movie"]').wait_for(timeout=15_000)
            assert protected_reads and all(auth and 'fixture-profile-token' in header for auth, header in protected_reads)
            assert len(tokens) == 1
            share = page.locator('[data-ui="item-action"][data-name="share"]').filter(visible=True).first
            await share.click(timeout=10_000)
            await page.wait_for_function("(url) => window.copiedText === url", arg=origin + MOVIE_URL)
            await browser.close()
            print("Verified: public layout desktop/mobile, Open Graph, clipboard, normal login + PIN picker, exact authenticated title, and private share button.")
    finally:
        await runner.cleanup()

if __name__ == "__main__":
    asyncio.run(main())
