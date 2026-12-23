// Stand-in for app/BackLink.tsx in scripts that render pages outside Next.js: the real one needs the app
// router mounted (useRouter), which only the Next.js server provides.
module.exports = function BackLink() {
  return null;
};
