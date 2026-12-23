import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Tomato Live — Real-time Dispatch Control Tower',
  description: 'Live order dispatch, geospatial rider tracking, ETA streaming, and grounded AI support dashboard.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
