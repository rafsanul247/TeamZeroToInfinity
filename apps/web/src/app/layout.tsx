import type { Metadata } from 'next';
import './globals.css';
import { Providers } from '@/components/Providers';

export const metadata: Metadata = {
  title: 'CHA-BAGAN OPS AI — Agentic Service-Mesh Incident Commander',
  description: 'Bounded agentic SRE control plane for Kolapata Pay (R1-R17)',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen antialiased selection:bg-emerald-500/30">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
