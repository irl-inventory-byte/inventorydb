---
name: Next.js app behind the Replit proxy
description: Why the Next app needs AUTH_URL and npm (not pnpm), and the package-firewall Next version constraint
---
- Behind the Replit proxy, Next middleware sees request.nextUrl origin as 0.0.0.0:5000; Auth.js then builds bad callbackUrls. Setting AUTH_URL fixes it (reqWithEnvURL).
**Why:** observed sign-in redirect with callbackUrl=https://0.0.0.0:5000/...
**How to apply:** keep AUTH_URL injected in both dev and prod commands; if a custom domain is added, set AUTH_URL explicitly in production.
- Workflow dev `run` must be a plain string; an args array with bash -c lost the env export.
- Replit's package firewall blocks Next 16.3.x and 16.4.0 (critical CVE); 16.4.3+ allowed.
