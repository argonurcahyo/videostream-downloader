import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title:       'Video Stream Downloader',
  description: 'Local dashboard for capturing and downloading video streams detected by the browser extension.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="h-full">
      <body className="h-full min-h-screen antialiased">
        {children}
      </body>
    </html>
  );
}
