import React from 'react';
import { BiPackage } from 'react-icons/bi';
import { Badge } from '@aiostreams/ui/badge';
import { cn } from '@aiostreams/ui/core/styling';
import { formatDateTime, relativeTime } from '@aiostreams/ui/core/format';
import type { StatusResponse } from '@/context/status';
import {
  DOCS_CHANGELOG_URL,
  ReleaseChannel,
  PROJECT_URL,
  releaseChannel,
  releaseNotes,
  docsEntryUrl,
  findDocsEntry,
} from '@/lib/changelog';
import {
  useReleases,
  type UseReleases,
} from '@/components/shared/releases/use-releases';
import { ReleasesDrawer } from '@/components/shared/releases/releases-drawer';
import { OverviewCard, Reading } from './overview-card';

const REPO_URL = PROJECT_URL;

const CHANNELS = {
  stable: { label: 'Stable', intent: 'success' },
  rc: { label: 'Release candidate', intent: 'blue' },
  dev: { label: 'Dev', intent: 'gray' },
} as const;

const HINT_LINK = 'hover:text-[--foreground] hover:underline';

function ExternalLink({
  href,
  title,
  className = 'hover:underline',
  children,
}: {
  href: string;
  title?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      className={className}
    >
      {children}
    </a>
  );
}

function dotted(items: React.ReactNode[]): React.ReactNode {
  const shown = items.filter(Boolean);
  if (shown.length === 0) return undefined;
  return shown.map((item, i) => (
    <React.Fragment key={i}>
      {i > 0 && ' · '}
      {item}
    </React.Fragment>
  ));
}

function LatestReading({
  tag,
  channel,
  releases,
}: {
  channel: ReleaseChannel;
  tag: string;
  releases: UseReleases;
}) {
  if (channel === 'dev') {
    return (
      <Reading label="Latest" value="—" hint="Not checked on dev builds" />
    );
  }
  if (releases.loading) {
    return <Reading label="Latest" value="—" hint="Checking for updates…" />;
  }
  if (releases.error) {
    const hint = `Couldn't check: ${releases.error}`;
    return (
      <Reading
        label="Latest"
        value="—"
        hint={<span title={hint}>{hint}</span>}
      />
    );
  }

  const latest = releases.newer[0];
  if (!latest) {
    const matched = releases.releases.some((r) => r.tag_name === tag);
    return (
      <Reading
        label="Latest"
        value={matched && !releases.hasMore ? 'Up to date' : 'Unconfirmed'}
        hint={
          releases.hasMore
            ? 'More release history is available'
            : matched
              ? 'No newer published release'
              : 'No matching Venaryo release found'
        }
      />
    );
  }

  const behind = releases.newer.length;
  const noun = 'release';
  return (
    <Reading
      label="Latest"
      value={
        <ExternalLink
          href={latest.html_url}
          className="text-amber-500 hover:underline"
        >
          {latest.tag_name}
        </ExternalLink>
      }
      hint={`${behind} ${noun}${behind === 1 ? '' : 's'} behind · released ${relativeTime(
        Date.parse(latest.published_at)
      )}`}
    />
  );
}

export function VersionCard({ status }: { status: StatusResponse }) {
  const { tag, commit } = status;
  const channel = releaseChannel(tag);
  const releases = useReleases(tag, channel, true);
  const [drawerOpen, setDrawerOpen] = React.useState(false);

  const builtAt = Date.parse(status.buildTime);
  const hasRelease = channel !== 'dev' && tag.toLowerCase() !== 'unknown';
  const showCommit = channel !== 'stable' && commit && commit !== 'unknown';

  const entry = findDocsEntry(
    releaseNotes(releases.releases),
    releases.newer[0]?.tag_name ?? tag
  );

  return (
    <>
      <OverviewCard
        icon={BiPackage}
        title="Version"
        aside={
          <Badge intent={CHANNELS[channel].intent} size="sm">
            {CHANNELS[channel].label}
          </Badge>
        }
      >
        <div className="grid gap-4 page-sm:grid-cols-3">
          <Reading
            label="Running"
            value={
              hasRelease ? (
                <ExternalLink href={`${REPO_URL}/releases/tag/${tag}`}>
                  {tag}
                </ExternalLink>
              ) : (
                tag
              )
            }
            hint={dotted([
              !Number.isNaN(builtAt) && (
                <span title={formatDateTime(status.buildTime)}>
                  Built {relativeTime(builtAt)}
                </span>
              ),
              showCommit && (
                <ExternalLink
                  href={`${REPO_URL}/commit/${commit}`}
                  className={cn('font-mono', HINT_LINK)}
                >
                  {commit}
                </ExternalLink>
              ),
            ])}
          />
          <LatestReading tag={tag} channel={channel} releases={releases} />
          <Reading
            label={
              entry
                ? `What's new in ${entry.version ?? entry.title}`
                : "What's new"
            }
            value={
              releases.loading ? (
                '—'
              ) : entry ? (
                <ExternalLink
                  href={docsEntryUrl(entry)}
                  title={entry.description ?? entry.title}
                >
                  {entry.title}
                </ExternalLink>
              ) : (
                <ExternalLink href={DOCS_CHANGELOG_URL}>Changelog</ExternalLink>
              )
            }
            hint={dotted([
              entry && (
                <ExternalLink href={DOCS_CHANGELOG_URL} className={HINT_LINK}>
                  Changelog
                </ExternalLink>
              ),
              channel !== 'dev' && (
                <button
                  type="button"
                  onClick={() => setDrawerOpen(true)}
                  className={HINT_LINK}
                >
                  All releases
                </button>
              ),
            ])}
          />
        </div>
      </OverviewCard>

      {channel !== 'dev' && (
        <ReleasesDrawer
          open={drawerOpen}
          onOpenChange={setDrawerOpen}
          channel={channel}
          releases={releases}
        />
      )}
    </>
  );
}
