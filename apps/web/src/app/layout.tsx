import type { Metadata } from "next";
import { headers } from "next/headers";
import "./globals.css";
import { AppProviders } from "@/components/AppProviders";

export const metadata: Metadata = {
  title: "MarkArtLand",
  description: "Local, cache-first AI comic-drama creation workspace",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Reading the request headers opts the route tree into dynamic rendering.
  // That is required for the per-request CSP nonce emitted by middleware to
  // match the HTML and framework scripts returned for this request.
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        {/* Apply the saved theme before paint to avoid a flash of the wrong theme. */}
        {/*
          suppressHydrationWarning is for the nonce, not the script body: browsers
          blank the nonce content attribute once the script is parsed, so React
          reads "" on the client, compares it to the server-rendered value and
          reports an unpatchable mismatch on every single page load. The one on
          <html> does not cover a nested element's attributes.
        */}
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var m=localStorage.getItem('mal_theme');if(m!=='system'&&m!=='light'&&m!=='dark')m='dark';var t=m;if(m==='system'){var mq=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)');t=mq&&mq.matches?'dark':'light';}var r=document.documentElement;r.classList.toggle('dark',t==='dark');r.classList.toggle('light',t==='light');r.setAttribute('data-theme',t==='dark'?'mal-dark':'mal-light');r.style.colorScheme=t;}catch(e){}})();`,
          }}
        />
      </head>
      <body>
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
