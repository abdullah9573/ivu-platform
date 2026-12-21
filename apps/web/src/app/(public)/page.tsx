import { Caveat } from 'next/font/google';
import { HomePage } from '@/features/public/HomePage';

// The home page shows the AI professor's whiteboard, whose notes are in Caveat (Design README,
// Type), so it declares the handwriting font here, as the live class layout does. The note shows
// on every visit, so the browser fetches the font once it is needed; it is not preloaded, so it
// never delays the first paint.
const hand = Caveat({
  subsets: ['latin'],
  weight: '600',
  variable: '--ff-hand',
  display: 'swap',
  preload: false,
});

/** Route /. */
export default function Page() {
  return (
    <div className={`${hand.variable} hand-font-scope`}>
      <HomePage />
    </div>
  );
}
