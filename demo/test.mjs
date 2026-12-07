// Browser test for the public artifact, built only from its own allowlisted files.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = fileURLToPath(new URL('./public/', import.meta.url));
const films = ['afterglow', 'tide', 'meridian'];
const expected = [
  'index.html',
  'screen.css',
  'screen.js',
  'mark.svg',
  ...films.flatMap((film) =>
    ['mp4', 'webp'].map((ext) => 'media/' + film + '.' + ext)
  ),
];
async function walk(root, prefix = '') {
  const entries = await readdir(root, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      assert(!entry.isSymbolicLink(), 'No symlinks in the published artifact');
      return entry.isDirectory()
        ? walk(join(root, entry.name), prefix + entry.name + '/')
        : [prefix + entry.name];
    })
  );
  return files.flat();
}
assert.deepEqual(
  (await walk(dir)).sort(),
  [...expected].sort(),
  'Unexpected public files'
);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.js': 'text/javascript',
  '.mp4': 'video/mp4',
  '.webp': 'image/webp',
};
const base = '/Venaryo/';
const server = createServer(async (req, res) => {
  try {
    const address = new URL(req.url, 'http://localhost').pathname;
    const file = address === base ? 'index.html' : address.slice(base.length);
    if (!address.startsWith(base) || !expected.includes(file)) {
      res.writeHead(404).end();
      return;
    }
    const bytes = await readFile(join(dir, file));
    const headers = {
      'Content-Type': types[extname(file)],
      'Accept-Ranges': 'bytes',
    };
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (range) {
      const start = Number(range[1]),
        end = range[2]
          ? Math.min(Number(range[2]), bytes.length - 1)
          : bytes.length - 1;
      if (start > end) {
        res
          .writeHead(416, { 'Content-Range': 'bytes */' + bytes.length })
          .end();
        return;
      }
      res
        .writeHead(206, {
          ...headers,
          'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length,
        })
        .end(bytes.subarray(start, end + 1));
    } else {
      res.writeHead(200, headers).end(bytes);
    }
  } catch {
    res.writeHead(500).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  let executablePath;
  for (const path of [
    process.env.DEMO_CHROME,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean)) {
    try {
      await access(path);
      executablePath = path;
      break;
    } catch {
      /* try the next browser */
    }
  }
  assert(
    executablePath,
    'Set DEMO_CHROME to an installed Chromium-compatible browser'
  );
  browser = await chromium.launch({ executablePath });
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
    [320, 720],
  ]) {
    const page = await browser.newPage({
      viewport: { width, height },
      reducedMotion: 'reduce',
    });
    const bad = [];
    page.on('pageerror', (err) => bad.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') bad.push(msg.text());
    });
    page.on('request', (req) => {
      if (!req.url().startsWith(origin + base)) bad.push(req.url());
    });
    page.on('response', (res) => {
      if (res.status() >= 400) bad.push(res.status() + ' ' + res.url());
    });
    await page.goto(origin + base);
    assert.equal(await page.title(), 'Screening room · Venaryo');
    await page.waitForFunction(
      () => document.querySelector('video').readyState >= 1
    );
    assert.equal(await page.locator('video').evaluate((v) => v.paused), true);
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth
      )
    );
    if (process.env.DEMO_SCREENSHOTS && width !== 320)
      await page.screenshot({
        path: join(
          process.env.DEMO_SCREENSHOTS,
          'screening-room-' + width + '.png'
        ),
        fullPage: true,
      });
    for (const [i, key] of films.entries()) {
      const button = page.locator('[data-film="' + key + '"]');
      await button.focus();
      await page.keyboard.press('Enter');
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      assert.equal(
        await page.locator('[data-film][aria-pressed=true]').count(),
        1
      );
      assert.equal(
        await page.locator('#catalog-no').textContent(),
        'Short no. 0' + (i + 1)
      );
      await page
        .getByRole('button', { name: 'Play short', exact: true })
        .click();
      await page.waitForFunction(() => {
        const v = document.querySelector('video');
        return !v.paused && v.currentTime > 0.1 && v.videoWidth > 0;
      });
      await page
        .getByRole('button', { name: 'Pause short', exact: true })
        .click();
      const metrics = await page
        .locator('video')
        .evaluate((v) => ({
          paused: v.paused,
          src: v.currentSrc,
          duration: v.duration,
          w: v.videoWidth,
          h: v.videoHeight,
        }));
      assert.equal(metrics.paused, true);
      assert.equal(metrics.src, origin + base + 'media/' + key + '.mp4');
      assert.ok(metrics.duration >= 8.9 && metrics.duration <= 9.1);
      assert.deepEqual([metrics.w, metrics.h], [800, 450]);
      await page.locator('video').evaluate((v) => {
        v.currentTime = 5;
      });
      await page.waitForFunction(() => {
        const v = document.querySelector('video');
        return !v.seeking && v.currentTime >= 4.9;
      });
    }
    // Switching back resumes in this tab but never starts playback or persists on reload.
    await page.getByRole('button', { name: /Afterglow.*Resume/ }).click();
    await page.waitForFunction(() => {
      const v = document.querySelector('video');
      return !v.seeking && v.currentTime >= 4.9 && v.paused;
    });
    await page.reload();
    await page.waitForFunction(
      () => document.querySelector('video').readyState >= 1
    );
    assert.equal(await page.locator('video').evaluate((v) => v.currentTime), 0);
    const transcode = page
      .locator('details')
      .filter({ has: page.locator('summary', { hasText: 'Transcode' }) });
    await transcode.locator('summary').focus();
    await page.keyboard.press('Enter');
    assert.equal(await transcode.evaluate((el) => el.open), true);
    assert.equal(
      await transcode.getByText(/not on GitHub Pages/).isVisible(),
      true
    );
    await page.keyboard.press('Enter');
    assert.equal(await transcode.evaluate((el) => el.open), false);
    assert.deepEqual(bad, []);
    await page.close();
    console.log(
      width +
        '×' +
        height +
        ': all three films played, paused and sought; resume, reload reset, keyboard, layout and requests passed.'
    );
  }
  const broken = await browser.newPage();
  await broken.route('**/media/tide.mp4', (route) =>
    route.fulfill({ status: 404, body: '' })
  );
  await broken.goto(origin + base);
  await broken.locator('[data-film=tide]').click();
  await broken.getByRole('button', { name: 'Play short' }).click();
  await broken.locator('#media-error').waitFor({ state: 'visible' });
  assert.equal(
    await broken.locator('#direct-film').getAttribute('href'),
    './media/tide.mp4'
  );
  await broken.locator('[data-film=meridian]').click();
  assert.equal(await broken.locator('#media-error').isVisible(), false);
  await broken.getByRole('button', { name: 'Play short' }).click();
  await broken.waitForFunction(
    () => document.querySelector('video').currentTime > 0.1
  );
  await broken.close();
  const fallback = await browser.newPage({ javaScriptEnabled: false });
  await fallback.goto(origin + base);
  assert.equal(
    await fallback
      .getByRole('link', { name: 'Tide Studies' })
      .getAttribute('href'),
    './media/tide.mp4'
  );
  assert.equal(await fallback.getByRole('button').count(), 0);
  await fallback.close();
  console.log(
    'Broken clip, recovery, JS-free fallback and artifact allowlist passed.'
  );
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
