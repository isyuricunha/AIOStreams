import Link from 'next/link';
import { REPO } from '@/components/legal-page';
import { gitConfig } from '@/lib/layout.shared';

const LINKS = [
  { label: 'Upstream terms', href: '/terms' },
  { label: 'Upstream privacy', href: '/privacy' },
  { label: 'License', href: `${REPO}/blob/${gitConfig.branch}/LICENSE` },
  { label: 'GitHub', href: REPO },
  { label: 'Upstream projects', href: 'https://github.com/AIOStreams' },
  { label: 'Upstream Discord', href: 'https://discord.viren070.me' },
];

export function SiteFooter() {
  return (
    <footer className="border-t border-fd-border">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-10 text-sm text-fd-muted-foreground sm:px-6">
        <p className="max-w-3xl">
          Venaryo connects to the catalogs and sources you configure. Use only
          sources you have permission to access. Historical AIOStreams resources
          are labeled separately.
        </p>
        <nav className="flex flex-wrap gap-x-5 gap-y-2">
          {LINKS.map((link) => (
            <Link
              key={link.label}
              href={link.href}
              className="hover:text-fd-foreground hover:underline"
            >
              {link.label}
            </Link>
          ))}
        </nav>
      </div>
    </footer>
  );
}
