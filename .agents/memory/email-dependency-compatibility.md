---
name: Email dependency compatibility
description: Why patched Nodemailer is shared with Auth.js despite its older optional peer range
---
Keep the receipt email dependency on a patched Nodemailer release and use an npm override referencing that direct dependency for Auth.js's optional mail peers.

**Why:** The latest available Auth.js beta and core still declared only Nodemailer 7/8 compatibility when security fixes required Nodemailer 10. The app uses Google login, not Auth.js's email provider. Downgrading authentication or retaining a second vulnerable mailer would be worse than sharing the patched version. Receipt-style MIME composition and the production build passed with the override.

**How to apply:** Recheck Auth.js peer support on future upgrades. Retest receipt recipients, text/HTML bodies, and PDF attachments after changing mailer majors. If adding email-based authentication, verify that provider explicitly rather than assuming the Google-login check covers it.
