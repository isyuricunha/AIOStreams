import { TorboxUsenetClient } from './torbox-usenet.js';
import {
  appConfig,
  ServiceId,
  createLogger,
  getSimpleTextHash,
  Cache,
  DistributedLock,
  getTimeTakenSincePoint,
  makeUrlLogSafe,
  Time,
} from '../utils/index.js';
import { StremThruService } from './stremthru.js';
import {
  selectFileInTorrentOrNZB,
  hashNzbUrl,
  buildResolveKey,
  removeDownloadOnAbort,
  parseFileNames,
  selectableFileNames,
} from './utils.js';
import {
  DebridServiceConfig,
  DebridDownload,
  PlaybackInfo,
  DebridError,
  TorrentDebridService,
  UsenetDebridService,
  DebridFailureCache,
} from './base.js';

const logger = createLogger('debrid:torbox');

export class TorboxDebridService
  implements TorrentDebridService, UsenetDebridService
{
  private readonly torboxApi: TorboxUsenetClient;
  private readonly stremthru: StremThruService;
  private readonly pollInterval: number;
  private readonly maxWaitTime: number;
  private static playbackLinkCache = Cache.getInstance<string, string | null>(
    'tb:link'
  );
  private static instantAvailabilityCache = Cache.getInstance<
    string,
    DebridDownload
  >('tb:instant-availability');
  readonly serviceName: ServiceId = 'torbox';
  readonly capabilities = { torrents: true, usenet: true };

  constructor(
    private readonly config: DebridServiceConfig,
    options?: { pollInterval?: number; maxWaitTime?: number }
  ) {
    this.pollInterval = options?.pollInterval ?? Time.Second * 10;
    this.maxWaitTime = options?.maxWaitTime ?? Time.Minute * 2;
    this.torboxApi = new TorboxUsenetClient(config.token);

    this.stremthru = new StremThruService({
      serviceName: this.serviceName,
      clientIp: config.clientIp,
      stremthru: {
        baseUrl: appConfig.builtins.stremthru.url,
        store: this.serviceName,
        token: config.token,
      },
      capabilities: { torrents: true, usenet: false },
    });
  }
  public async listMagnets(): Promise<DebridDownload[]> {
    return this.stremthru.listMagnets();
  }
  public async getMagnet(magnetId: string): Promise<DebridDownload> {
    return this.stremthru.getMagnet(magnetId);
  }

  public async removeMagnet(magnetId: string): Promise<void> {
    return this.stremthru.removeMagnet(magnetId);
  }

  public async removeNzb(nzbId: string): Promise<void> {
    await this.torboxApi.remove(nzbId);
    logger.debug(`Removed usenet download ${nzbId} from Torbox`);
  }

  public async checkMagnets(
    magnets: string[],
    sid?: string,
    checkOwned: boolean = true
  ) {
    return this.stremthru.checkMagnets(magnets, sid, checkOwned);
  }

  public async addMagnet(magnet: string): Promise<DebridDownload> {
    return this.stremthru.addMagnet(magnet);
  }

  public async addTorrent(
    file: Buffer,
    name?: string
  ): Promise<DebridDownload> {
    return this.stremthru.addTorrent(file, name);
  }

  public async generateTorrentLink(
    link: string,
    clientIp?: string
  ): Promise<string> {
    return this.stremthru.generateTorrentLink(link, clientIp);
  }

  public async checkNzbs(
    nzbs: { name?: string; hash?: string }[]
  ): Promise<DebridDownload[]> {
    nzbs = nzbs.filter((nzb) => nzb.hash);
    if (nzbs.length === 0) {
      return [];
    }
    const cachedResults: DebridDownload[] = [];
    const hashesToCheck: string[] = [];
    for (const { hash } of nzbs as { hash: string }[]) {
      const cacheKey = getSimpleTextHash(hash);
      const cached =
        await TorboxDebridService.instantAvailabilityCache.get(cacheKey);
      if (cached) {
        cachedResults.push(cached);
      } else {
        hashesToCheck.push(hash);
      }
    }

    if (hashesToCheck.length > 0) {
      const results = await this.torboxApi.check(hashesToCheck);
      const newResults = results.map((item) => ({
        id: -1,
        hash: item.hash,
        size: item.size,
        status: 'cached' as const,
        files: item.files?.map((file) => ({
          id: file.id ?? undefined,
          name: file.short_name ?? file.name ?? '',
          size: file.size ?? 0,
          mimeType: file.mimetype ?? undefined,
        })),
      }));
      newResults
        .filter((item) => item.hash)
        .forEach((item) => {
          TorboxDebridService.instantAvailabilityCache.set(
            getSimpleTextHash(item.hash!),
            item,
            appConfig.builtins.debrid.instantAvailabilityCacheTtl
          );
        });

      return [...cachedResults, ...newResults];
    }

    return cachedResults;
  }

  public async addNzb(nzb: string, name: string): Promise<DebridDownload> {
    const id = await this.torboxApi.create(nzb, name);
    return this.getNzb(String(id));
  }

  private static libraryCache = Cache.getInstance<string, DebridDownload[]>(
    'tb:library'
  );

  private async _fetchNzbList(id: string): Promise<DebridDownload[]> {
    const usenetDownload = await this.torboxApi.get(id);
    let status: DebridDownload['status'] = 'queued';
    logger.debug(`computing usenet status`, {
      downloadFinished: usenetDownload.download_finished,
      downloadPresent: usenetDownload.download_present,
      downloadState: usenetDownload.download_state,
      progress: usenetDownload.progress,
      eta: usenetDownload.eta,
      active: usenetDownload.active,
    });
    if (
      usenetDownload.download_finished &&
      (usenetDownload.download_present ||
        usenetDownload.download_state
          ?.toLowerCase()
          .startsWith('direct unpack: completed'))
    ) {
      status = 'downloaded';
    } else if (
      usenetDownload.progress &&
      usenetDownload.progress > 0 &&
      usenetDownload.active
    ) {
      status = 'downloading';
    } else if (usenetDownload.download_state?.toLowerCase().includes('fail')) {
      status = 'failed';
    } else if (
      usenetDownload.download_state?.toLowerCase().includes('invalid')
    ) {
      status = 'invalid';
    }
    return [
      {
        id: usenetDownload.id ?? -1,
        hash: usenetDownload.hash ?? undefined,
        name: usenetDownload.name ?? undefined,
        status,
        addedAt: usenetDownload.created_at ?? undefined,
        files: (usenetDownload.files ?? []).map((file) => ({
          id: file.id ?? -1,
          mimeType: file.mimetype ?? undefined,
          name: file.short_name ?? file.name ?? '',
          size: file.size ?? 0,
        })),
      },
    ];
  }

  public async listNzbs(id?: string): Promise<DebridDownload[]> {
    // If fetching a specific ID, bypass cache
    if (id) {
      return this._fetchNzbList(id);
    }

    const cacheKey = `torbox:usenet:${getSimpleTextHash(this.config.token)}`;
    const limit = Math.min(
      Math.max(appConfig.builtins.debrid.libraryPageSize, 100),
      1000
    );
    const maxItems = appConfig.builtins.debrid.libraryPageLimit * limit;

    // Check for stale cache before acquiring the lock
    const cached = await TorboxDebridService.libraryCache.get(cacheKey);
    if (cached) {
      const remainingTTL =
        await TorboxDebridService.libraryCache.getTTL(cacheKey);
      if (remainingTTL !== null && remainingTTL > 0) {
        const age = appConfig.builtins.debrid.libraryCacheTtl - remainingTTL;
        if (age > appConfig.builtins.debrid.libraryStaleThreshold) {
          logger.debug(
            `Library cache for TorBox usenet is stale (age: ${age}s), triggering background refresh`
          );
          this.refreshNzbsInBackground(cacheKey, limit, maxItems).catch((err) =>
            logger.error(
              `Background library refresh failed for TorBox usenet`,
              err
            )
          );
        }
        return cached;
      }
    }

    const { result } = await DistributedLock.getInstance().withLock(
      `tb:library:usenet:${cacheKey}`,
      async () => {
        const cached = await TorboxDebridService.libraryCache.get(cacheKey);
        if (cached) {
          logger.debug(`Using cached usenet list for TorBox`);
          return cached;
        }

        return this.fetchAndCacheNzbs(cacheKey, limit, maxItems);
      },
      { type: 'memory', timeout: 10000 }
    );
    return result;
  }

  private async fetchAndCacheNzbs(
    cacheKey: string,
    limit: number,
    maxItems: number
  ): Promise<DebridDownload[]> {
    const start = Date.now();
    const allItems: DebridDownload[] = [];
    let offset = 0;

    while (offset < maxItems) {
      const items = await this.torboxApi.page(limit, offset);
      for (const usenetDownload of items) {
        let status: DebridDownload['status'] = 'queued';
        if (
          usenetDownload.download_finished &&
          usenetDownload.download_present
        ) {
          status = 'downloaded';
        } else if (usenetDownload.progress && usenetDownload.progress > 0) {
          status = 'downloading';
        }
        allItems.push({
          id: usenetDownload.id ?? -1,
          hash: usenetDownload.hash ?? undefined,
          name: usenetDownload.name ?? undefined,
          status,
          addedAt: usenetDownload.created_at ?? undefined,
        });
      }

      if (items.length < limit) break;
      offset += limit;
    }

    logger.debug(`Listed usenet downloads from TorBox`, {
      count: allItems.length,
      timeTaken: getTimeTakenSincePoint(start),
    });

    await TorboxDebridService.libraryCache.set(
      cacheKey,
      allItems,
      appConfig.builtins.debrid.libraryCacheTtl,
      true
    );

    return allItems;
  }

  private async refreshNzbsInBackground(
    cacheKey: string,
    limit: number,
    maxItems: number
  ): Promise<void> {
    const lockKey = `tb:library:usenet:refresh:${cacheKey}`;
    await DistributedLock.getInstance().withLock(
      lockKey,
      async () => {
        await TorboxDebridService.libraryCache.delete(cacheKey);
        return this.fetchAndCacheNzbs(cacheKey, limit, maxItems);
      },
      { type: 'memory', timeout: 1000 }
    );
  }

  public async refreshLibraryCache(
    sources?: ('torrent' | 'nzb')[]
  ): Promise<void> {
    const includeTorrents =
      !sources || sources.length === 0 || sources.includes('torrent');
    const includeNzbs =
      !sources || sources.length === 0 || sources.includes('nzb');

    // Refresh magnets (delegated to StremThru)
    if (includeTorrents) {
      await this.stremthru.refreshLibraryCache();
    }

    // Refresh NZBs
    if (includeNzbs) {
      const cacheKey = `torbox:usenet:${getSimpleTextHash(this.config.token)}`;
      const limit = Math.min(
        Math.max(appConfig.builtins.debrid.libraryPageSize, 100),
        1000
      );
      const maxItems = appConfig.builtins.debrid.libraryPageLimit * limit;
      await TorboxDebridService.libraryCache.delete(cacheKey);
      await this.fetchAndCacheNzbs(cacheKey, limit, maxItems);
    }
  }

  public async getNzb(nzbId: string): Promise<DebridDownload> {
    const items = await this._fetchNzbList(nzbId);
    return items[0];
  }

  public async generateUsenetLink(
    downloadId: string,
    fileId?: string,
    clientIp?: string
  ): Promise<string> {
    return this.torboxApi.link(downloadId, fileId, clientIp);
  }
  public async resolve(
    playbackInfo: PlaybackInfo,
    filename: string,
    cacheAndPlay: boolean,
    autoRemoveDownloads?: boolean,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    if (playbackInfo.type === 'torrent') {
      return this.stremthru.resolve(
        playbackInfo,
        filename,
        cacheAndPlay,
        autoRemoveDownloads,
        signal
      );
    }
    const { result } = await DistributedLock.getInstance().withLock(
      buildResolveKey(
        'tb:lock',
        this.serviceName,
        playbackInfo,
        filename,
        this.config.token,
        this.config.clientIp,
        { cacheAndPlay, autoRemoveDownloads }
      ),
      () =>
        this._resolve(
          playbackInfo,
          filename,
          cacheAndPlay,
          autoRemoveDownloads,
          signal
        ),
      {
        timeout: cacheAndPlay ? this.maxWaitTime + this.pollInterval : 30000,
        ttl: cacheAndPlay
          ? this.maxWaitTime + this.pollInterval + 10000
          : 40000,
      }
    );
    return result;
  }

  private async _resolve(
    playbackInfo: PlaybackInfo & { type: 'usenet' },
    filename: string,
    cacheAndPlay: boolean,
    autoRemoveDownloads?: boolean,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    const { nzb, metadata, hash } = playbackInfo;
    const cacheKey = buildResolveKey(
      'tb:cache',
      this.serviceName,
      playbackInfo,
      filename,
      this.config.token,
      this.config.clientIp
    );
    const cachedLink =
      await TorboxDebridService.playbackLinkCache.get(cacheKey);

    if (cachedLink !== undefined) {
      logger.debug(`Using cached link for ${nzb ? makeUrlLogSafe(nzb) : hash}`);
      if (cachedLink === null) {
        if (!cacheAndPlay) {
          return undefined;
        }
      } else {
        return cachedLink;
      }
    }

    if (nzb) {
      await DebridFailureCache.check(
        this.serviceName,
        'usenet',
        hashNzbUrl(nzb, false)
      );
    }

    let usenetDownload: DebridDownload;

    if (!nzb) {
      // Library item — no NZB URL, look up existing download
      if (playbackInfo.serviceItemId) {
        // Direct ID lookup from catalog
        logger.debug(`Resolving library usenet item by serviceItemId`, {
          serviceItemId: playbackInfo.serviceItemId,
        });
        const fullItems = await this._fetchNzbList(playbackInfo.serviceItemId);
        usenetDownload = fullItems[0];
      } else {
        // Fallback: hash-based lookup
        logger.debug(`Resolving library usenet item by hash`, { hash });
        const libraryItems = await this.listNzbs();
        const existingItem = libraryItems.find((item) => item.hash === hash);
        if (!existingItem) {
          throw new DebridError(
            'Could not find usenet download in library by hash',
            {
              statusCode: 404,
              statusText: 'Not found',
              code: 'NOT_FOUND',
              headers: {},
              body: { hash },
              type: 'api_error',
            }
          );
        }
        const fullItems = await this._fetchNzbList(existingItem.id.toString());
        usenetDownload = fullItems[0];
      }

      logger.debug(`Found library usenet item`, {
        id: usenetDownload.id,
        status: usenetDownload.status,
        name: usenetDownload.name,
      });
    } else {
      logger.debug(`Adding usenet download for ${makeUrlLogSafe(nzb)}`, {
        hash,
      });

      usenetDownload = await this.addNzb(nzb, filename);

      logger.debug(`Usenet download added for ${makeUrlLogSafe(nzb)}`, {
        status: usenetDownload.status,
        id: usenetDownload.id,
      });

      // If this attempt loses a parallel failover race, drop the usenet
      // download we just added (library lookups above are left intact).
      removeDownloadOnAbort(
        signal,
        { id: usenetDownload.id },
        (id) => this.removeNzb(id),
        (m) => logger.warn(m)
      );
    }

    if (usenetDownload.status !== 'downloaded') {
      // temporarily cache the null value for 1m
      TorboxDebridService.playbackLinkCache.set(cacheKey, null, 60);
      if (!cacheAndPlay) {
        return undefined;
      }
      // poll status when cacheAndPlay is true
      const maxPolls = Math.ceil(this.maxWaitTime / this.pollInterval);
      for (let i = 0; i < maxPolls; i++) {
        if (signal?.aborted) {
          throw new DebridError('resolve aborted (failover lost)', {
            statusCode: 499,
            statusText: 'Client Closed Request',
            code: 'UNKNOWN',
            headers: {},
            body: null,
            type: 'api_error',
          });
        }
        await new Promise((resolve) => setTimeout(resolve, this.pollInterval));
        const usenetList = await this._fetchNzbList(
          usenetDownload.id.toString()
        );
        const usenetDownloadInList = usenetList.find(
          (usenet) => usenet.hash === hash || usenet.id === usenetDownload.id
        );
        if (!usenetDownloadInList) {
          logger.warn(
            `Failed to find ${nzb ? makeUrlLogSafe(nzb) : hash} in list`
          );
        } else {
          logger.debug(
            `Polled status for ${nzb ? makeUrlLogSafe(nzb) : hash}`,
            {
              attempt: i + 1,
              status: usenetDownloadInList.status,
            }
          );
          if (usenetDownloadInList.status === 'downloaded') {
            usenetDownload = usenetDownloadInList;
            break;
          }
          if (
            ['failed', 'invalid'].includes(usenetDownloadInList.status ?? '')
          ) {
            const err = new DebridError(
              `Usenet download ${usenetDownloadInList.status}`,
              {
                statusCode: 400,
                statusText: `Usenet download ${usenetDownloadInList.status}`,
                code: 'DOWNLOAD_FAILED',
                headers: {},
                body: usenetDownloadInList,
                type: 'api_error',
              }
            );
            if (nzb)
              DebridFailureCache.mark(
                this.serviceName,
                'usenet',
                hashNzbUrl(nzb, false),
                err
              ).catch(() => {});
            throw err;
          }
        }
      }
      if (usenetDownload.status !== 'downloaded') {
        throw new DebridError(
          `Usenet download timed out waiting for completion (status: ${usenetDownload.status})`,
          {
            statusCode: 408,
            statusText: 'Timeout',
            code: 'TIMEOUT',
            headers: {},
            body: usenetDownload,
            type: 'api_error',
          }
        );
      }
    }

    if (!usenetDownload.files?.length) {
      throw new DebridError('No files found for usenet download', {
        statusCode: 400,
        statusText: 'No files found for usenet download',
        code: 'NO_MATCHING_FILE',
        headers: {},
        body: usenetDownload,
        type: 'api_error',
      });
    }

    let fileId: number | undefined;
    if (playbackInfo.fileIndex !== undefined) {
      // Direct file index specified (e.g. from catalog meta)
      fileId = playbackInfo.fileIndex;
      logger.debug(`Using specified fileIndex`, { fileId });
    } else if (usenetDownload.files.length > 1) {
      const nzbInfo = {
        type: 'usenet' as const,
        nzb: nzb,
        hash: hash,
        title: usenetDownload.name,
        file: usenetDownload.files[playbackInfo.index ?? 0],
        metadata: metadata,
        size: usenetDownload.size || 0,
      };
      const parsedFiles = await parseFileNames(
        selectableFileNames(usenetDownload.name ?? '', usenetDownload.files)
      );

      const file = await selectFileInTorrentOrNZB(
        nzbInfo,
        usenetDownload,
        parsedFiles,
        metadata,
        {
          chosenFilename: playbackInfo.filename,
          chosenIndex: playbackInfo.index,
        }
      );

      if (!file) {
        throw new DebridError('No matching file found', {
          statusCode: 400,
          statusText: 'No matching file found',
          code: 'NO_MATCHING_FILE',
          headers: {},
          body: file,
          type: 'api_error',
        });
      }

      logger.debug(`Found matching file`, {
        chosenFile: file.name,
        chosenIndex: file.id,
        availableFiles: `[${usenetDownload.files.map((file) => file.name).join(', ')}]`,
      });

      fileId = file.id;
    }

    const playbackLink = await this.generateUsenetLink(
      usenetDownload.id.toString(),
      fileId?.toString(),
      this.config.clientIp
    );

    await TorboxDebridService.playbackLinkCache.set(
      cacheKey,
      playbackLink,
      appConfig.builtins.debrid.instantAvailabilityCacheTtl,
      true
    );

    if (autoRemoveDownloads && usenetDownload.id && nzb) {
      this.removeNzb(usenetDownload.id.toString()).catch((err) => {
        logger.warn(
          `Failed to cleanup usenet download ${usenetDownload.id} after resolve: ${err.message}`
        );
      });
    }

    return playbackLink;
  }
}
