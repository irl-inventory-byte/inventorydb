import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Replit's preview runs the dev server behind a proxy on *.replit.dev, so allow those origins in dev.
  allowedDevOrigins: ["**.replit.dev", "**.repl.co", "**.replit.app"],
  // HarfBuzz (Kannada text on the FO bag letter) loads its .wasm file next to its own module file,
  // which only works when it is loaded from node_modules rather than bundled.
  serverExternalPackages: ["harfbuzzjs"],
  experimental: {
    // Next.js caches a visited dynamic page in the browser for a little while (30s by default) and can
    // reuse it for the NEXT dynamic navigation under some conditions. That's almost certainly why every
    // power bank you click shows the same rig (IC-151) — whichever dynamic item page loaded first got
    // stuck in this cache and kept being reused. Setting "dynamic" to 0 tells Next.js to never reuse a
    // cached dynamic page client-side — every click to /inventory/[id] always fetches fresh.
    staleTimes: {
      dynamic: 0,
    },
    // Travel Desk imports upload the whole Excel workbook (~0.6 MB today); Lost / Retired reports carry
    // up to 20 MB of photos and PDFs (src/lib/report-files.ts). The default limit is 1 MB.
    serverActions: {
      bodySizeLimit: "25mb",
    },
    // The proxy (src/proxy.ts) buffers request bodies up to this size (10 MB by default), so a report
    // with large files must fit here too.
    proxyClientMaxBodySize: "25mb",
  },
  // Item type photos (public/item-images) never change: let browsers keep them for a week.
  async headers() {
    return [{ source: "/item-images/:file*", headers: [{ key: "Cache-Control", value: "public, max-age=604800" }] }];
  },
};

export default nextConfig;