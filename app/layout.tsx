import type { Metadata, Viewport } from 'next';
import { Michroma } from 'next/font/google';
import { Analytics } from '@vercel/analytics/next';
import { getTheme } from '@/lib/theme';
import './globals.css';

// Geometric sci-fi face for the Iron-Man HUD. Self-hosted by next/font (no
// external request, so the nonce-CSP is unaffected). Exposed as a CSS var —
// only the `font-hud` utility opts in; body text keeps the system stack.
const michroma = Michroma({
  weight: '400',
  subsets: ['latin'],
  variable: '--font-michroma',
  display: 'swap',
});

// Every page must be rendered per-request so Next can inject the CSP nonce
// generated in proxy.ts — a prerendered page would ship inline scripts
// without a nonce and the browser would block them.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Jarvis — SECOM',
  description: 'Assistente de dados da SECOM',
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'Jarvis',
  },
};

const THEME_COLORS = { light: '#f2f2f7', dark: '#03030a' };

export async function generateViewport(): Promise<Viewport> {
  const theme = await getTheme();
  return {
    width: 'device-width',
    initialScale: 1,
    viewportFit: 'cover',
    interactiveWidget: 'resizes-content',
    themeColor:
      theme === 'system'
        ? [
            { media: '(prefers-color-scheme: light)', color: THEME_COLORS.light },
            { media: '(prefers-color-scheme: dark)', color: THEME_COLORS.dark },
          ]
        : THEME_COLORS[theme],
  };
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // "system" carries no class: light-dark() in globals.css follows the OS.
  // An explicit cookie pins color-scheme via the .light/.dark class — set
  // server-side so the first paint is already correct (no FOUC, no inline JS).
  const theme = await getTheme();
  return (
    <html
      lang="pt-BR"
      className={theme === 'system' ? michroma.variable : `${theme} ${michroma.variable}`}
      suppressHydrationWarning
    >
      {/* HUD is the app-wide identity: .hud-theme on the body forces the
          dark Iron-Man palette everywhere, so every page shares one look. */}
      <body className="hud-theme">
        {children}
        <Analytics />
      </body>
    </html>
  );
}
