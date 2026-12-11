import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = await mkdtemp(join(tmpdir(), 'venaryo-cache-warm-task-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  SECRET_KEY: randomBytes(32).toString('hex'),
  DATABASE_URI: 'sqlite://' + join(directory, 'fixture.sqlite'),
  DATA_FOLDER: directory,
  BASE_URL: 'http://127.0.0.1:3000',
  REDIS_URI: process.env.TEST_CACHE_WARM_REDIS_URI ?? '',
  ALLOW_PRIVATE_URLS: 'true',
  AIOSTREAMS_AUTH_REQUIRED: 'false',
  VENARYO_CACHE_WARM_ENABLED: 'true',
  VENARYO_CACHE_WARM_ALIASES: 'fixture',
  VENARYO_CACHE_WARM_MAX_REQUESTS: '32',
  CATALOG_CACHE_TTL: '1800',
  META_CACHE_TTL: '3600',
  LOG_LEVEL: 'error',
});
const requests = [];
const item = (id) => ({ id, type: 'movie', name: id });
const manifest = {
  id: 'fixture.cache',
  name: 'Fixture',
  version: '1.0.0',
  types: ['movie'],
  resources: ['catalog', 'meta'],
  catalogs: [
    { type: 'movie', id: 'home', name: 'Home' },
    { type: 'movie', id: 'second', name: 'Second' },
    {
      type: 'movie',
      id: 'search',
      name: 'Search',
      extra: [{ name: 'search', isRequired: true }],
    },
  ],
};
const server = createServer((req, res) => {
  const path = req.url ?? '';
  requests.push(path);
  res.setHeader('Content-Type', 'application/json');
  if (path === '/manifest.json') res.end(JSON.stringify(manifest));
  else if (path === '/catalog/movie/home.json')
    res.end(JSON.stringify({ metas: [item('tt0000001')] }));
  else if (path === '/catalog/movie/second.json')
    res.end(JSON.stringify({ metas: [item('tt0000002'), item('tt0000001')] }));
  else if (path.startsWith('/meta/movie/'))
    res.end(
      JSON.stringify({ meta: item(path.split('/').pop().replace('.json', '')) })
    );
  else {
    res.statusCode = 404;
    res.end('{}');
  }
});
const core = await import('@aiostreams/core');
const { registerCacheWarmTask, stopCacheWarmTask } =
  await import('../../src/routes/jellyfin/cache-warm.ts');
try {
  await core.initDb(process.env.DATABASE_URI);
  await core.initialiseConfig();
  await core.Cache.testRedisConnection();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const password = randomBytes(20).toString('hex');
  const { uuid, encryptedPassword } = await core.UserRepository.createUser(
    {
      presets: [
        {
          type: 'custom',
          instanceId: 'fixtureaddon',
          enabled: true,
          options: {
            name: 'Fixture',
            manifestUrl: origin + '/manifest.json',
            timeout: 3000,
          },
        },
      ],
      checkOwned: true,
      formatter: { id: 'gdrive' },
      sortCriteria: { global: [] },
      profiles: [
        { id: '', name: 'Owner' },
        { id: 'locked', name: 'Locked', lock: '123456' },
      ],
    },
    password
  );
  await core.settingsStore.set('api.aliasedConfigurations', {
    fixture: { uuid, password: encryptedPassword },
  });
  await core.WatchStateRepository.upsert(
    { uuid, profile: '' },
    {
      itemKey: 'movie|tt0000003',
      kind: 'movie',
      mediaType: 'movie',
      baseId: 'tt0000003',
    },
    { favorite: true }
  );
  await core.WatchStateRepository.upsert(
    { uuid, profile: 'locked' },
    {
      itemKey: 'movie|tt0000004',
      kind: 'movie',
      mediaType: 'movie',
      baseId: 'tt0000004',
    },
    { favorite: true }
  );
  const before = await core
    .getDb()
    .one(core.sql`SELECT accessed_at FROM users WHERE uuid = ${uuid}`);
  for (const name of ['manifest', 'catalog', 'meta'])
    await core.Cache.getInstance(name).clear();
  requests.length = 0;
  registerCacheWarmTask();
  const result = await core.TaskManager.runNow('venaryo-cache-warm');
  assert.equal(result.ok, true, result.message);
  for (const path of [
    '/manifest.json',
    '/catalog/movie/home.json',
    '/catalog/movie/second.json',
    '/meta/movie/tt0000001.json',
    '/meta/movie/tt0000002.json',
    '/meta/movie/tt0000003.json',
  ])
    assert.equal(
      requests.filter((p) => p === path).length,
      1,
      'expected one request for ' + path + '; saw ' + JSON.stringify(requests)
    );
  assert.equal(
    requests.some(
      (p) =>
        p.includes('tt0000004') ||
        p.includes('/search') ||
        p.includes('/stream/')
    ),
    false
  );
  const after = await core
    .getDb()
    .one(core.sql`SELECT accessed_at FROM users WHERE uuid = ${uuid}`);
  assert.deepEqual(after, before);
  const count = requests.length;
  const repeat = await core.TaskManager.runNow('venaryo-cache-warm');
  assert.equal(repeat.ok, true, repeat.message);
  assert.equal(
    requests.length,
    count,
    'second run reuses fresh native entries'
  );
  console.log('cache warm integration passed');
} finally {
  core.TaskManager.stopAll();
  await stopCacheWarmTask();
  server.closeAllConnections();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await core.DistributedLock.getInstance().close();
  await core.Cache.close();
  await core.closeDb();
  await rm(directory, { recursive: true, force: true });
}

process.exit(0);
