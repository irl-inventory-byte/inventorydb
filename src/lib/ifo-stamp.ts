import type { PhotoLocation } from './ifo-trip';


export function photoTime(at: number) {
  const date = new Date(at);
  const day = date.toLocaleDateString('en-GB', {timeZone:'Asia/Kolkata',day:'2-digit',month:'short',year:'numeric'});
  const time = date.toLocaleTimeString('en-US', {timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:true});
  return {day, time};
}

export function photoStamp(at: number, {lat, lng}: PhotoLocation) {
  const {day, time} = photoTime(at);
  const position = `${Math.abs(lat).toFixed(5)}° ${lat < 0 ? 'S' : 'N'}   ·   ${Math.abs(lng).toFixed(5)}° ${lng < 0 ? 'W' : 'E'}`;
  return { day, time, position };
}

export function stampSvg(at: number, location: PhotoLocation, width = 1000) {
  const {day, time, position} = photoStamp(at, location);
  const name = location.area || 'Area unavailable';
  const label = name.length > 37 ? name.slice(0,36) + '…' : name;
  const safe = label.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const size = Math.min(36, Math.floor(950 / label.length));
  const height = Math.round(width * 0.21);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 1000 210" preserveAspectRatio="none">
    <rect width="1000" height="210" fill="#0b1c30"/><rect width="9" height="210" fill="#50e4bf"/>
    <g fill="none" stroke="#50e4bf" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="61" cy="53" r="20"/><path d="M61 41v13l9 5"/>
      <path d="M61 132 Q43 111 43 103 A18 18 0 1 1 79 103 Q79 111 61 132Z"/><circle cx="61" cy="103" r="5"/>
    </g>
    <g font-family="DejaVu Sans, sans-serif">
      <text x="106" y="66" font-size="37" font-weight="bold" fill="white">${day} · ${time} IST</text>
      <text x="106" y="122" font-size="${size}" font-weight="bold" fill="#50e4bf">${safe}</text>
      <text x="106" y="173" font-size="35" fill="#cfe3f8">${position}</text>
      <path d="M810 32v146" stroke="#415268" stroke-width="2"/>
      <text x="902" y="96" text-anchor="middle" font-size="40" font-weight="bold" fill="white">IFO</text>
      <text x="902" y="134" text-anchor="middle" font-size="22" font-weight="bold" fill="#50e4bf">GPS</text>
    </g></svg>`;
  return { svg, height };
}
