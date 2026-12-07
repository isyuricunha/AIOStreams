import type { Metadata } from 'next';
import { Provider } from '@/components/provider';
import { SITE_URL, sharedOpenGraph } from '@/lib/site';
import './global.css';

const DESCRIPTION =
  'Self-host Venaryo and connect your catalogs, sources, and player.';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    template: '%s | Venaryo',
    default: 'Venaryo',
  },
  description: DESCRIPTION,
  openGraph: {
    ...sharedOpenGraph,
    type: 'website',
    url: SITE_URL,
    title: {
      template: '%s | Venaryo',
      default: 'Venaryo',
    },
    description: DESCRIPTION,
  },
};

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="flex flex-col min-h-screen">
        <aside className="p-2 text-center text-sm">
          Venaryo documentation preview. Historical AIOStreams releases, apps,
          and hosting offers are upstream resources.{' '}
          <a
            className="underline"
            href="https://github.com/isyuricunha/AIOStreams/tree/Venaryo"
          >
            Venaryo installation and releases
          </a>
        </aside>
        <Provider>{children}</Provider>
      </body>
    </html>
  );
}
