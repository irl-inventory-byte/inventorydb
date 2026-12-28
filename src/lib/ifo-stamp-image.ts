import sharp from 'sharp';
import type { PhotoLocation } from './ifo-trip';
import { stampSvg } from './ifo-stamp';

/** Append rather than cover the item or its serial number. Re-encode without EXIF. */
export async function stampTripImage(file: File, at: number, location: PhotoLocation) {
  if (file.size > 10 * 1024 * 1024) throw new Error('Photo too large. Use a photo under 10 MB.');
  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    const image = sharp(bytes, {limitInputPixels: 50_000_000, pages: 1});
    const meta = await image.metadata();
    if (!['jpeg','png','webp','heif','tiff','gif'].includes(meta.format)) throw new Error();
    const {data, info} = await image.autoOrient().resize({width:1600,height:1600,fit:'inside',withoutEnlargement:true})
      .flatten({background:'#fff'}).toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
    if (info.width < 120) throw new Error();
    const {height, svg} = stampSvg(at, location, info.width);
    const result = await sharp(data,{raw:info}).extend({bottom:height,background:'#0b1c30'})
      .composite([{input:Buffer.from(svg),left:0,top:info.height}]).jpeg({quality:90}).toBuffer();
    return new File([new Uint8Array(result)], 'ifo-photo.jpg', {type:'image/jpeg'});
  } catch {
    console.warn({event:'ifo_photo_stamp_failed'});
    throw new Error('Could not stamp this photo. Retake it or choose a larger JPEG or PNG.');
  }
}
