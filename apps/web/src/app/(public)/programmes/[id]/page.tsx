import type { Metadata } from 'next';
import type { PublicCatalogEntryDetail } from '@ivu/contracts';
import { ProgrammeDetailPage } from '@/features/public/catalog/ProgrammeDetailPage';
import { USE_MOCKS } from '@/lib/mode';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The entry's title for the page's metadata, read on the server from the public catalog route
 * (task 22; public, cached by the API for five minutes). Mock data lives only in the browser, so
 * in mock mode, and whenever the API does not answer quickly, the page keeps a generic title.
 */
async function entryTitle(id: string): Promise<string | undefined> {
  const base = process.env.NEXT_PUBLIC_API_BASE_URL;
  if (USE_MOCKS || !base || !UUID.test(id)) return undefined;
  try {
    const res = await fetch(`${base}/v1/public/catalog/${id}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
      // Reused for five minutes, as the API's own cache: random addresses cannot make this server
      // call the API once per page view of the same entry (security review).
      next: { revalidate: 300 },
    });
    if (!res.ok) return undefined;
    const entry = (await res.json()) as Partial<PublicCatalogEntryDetail>;
    return typeof entry.title === 'string' ? entry.title.slice(0, 120) : undefined;
  } catch {
    return undefined;
  }
}

/** Title, description and canonical address of one programme page. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const title = await entryTitle(id);
  return {
    title: title ?? 'Programme',
    description: `${title ?? 'An IVU programme'}: length, start date, fees, entry requirements, who awards it and how to apply.`,
    alternates: { canonical: `/programmes/${encodeURIComponent(id)}` },
  };
}

/** Route /programmes/[id]: one catalog entry. */
export default function Page() {
  return <ProgrammeDetailPage />;
}
