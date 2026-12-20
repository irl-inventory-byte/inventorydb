/** Map pins (and an address used when the sheet has none) set here instead of in the hub sheet, by city (lower case).
 * Used by Hub Overview and by the QC tracker sheet upload (road time from the hub). */
const BANGALORE_PIN = {
  pos: [12.9278255, 77.632838] as [number, number],
  query: "Instawork India, Koramangala, Bengaluru",
  address: "Instawork India, 4th Floor, 3rd Block, Koramangala, Bengaluru, Karnataka 560034",
  link: "https://www.google.com/maps/place/Instawork+India/data=!4m2!3m1!1s0x0:0x46b2109d381882f4",
};
export const MAP_PINS: Record<string, { pos: [number, number]; query: string; address?: string; link: string }> = {
  bangalore: BANGALORE_PIN,
  bengaluru: BANGALORE_PIN,
};
