'use client';

import { useEffect, useState } from 'react';
import { watchTripLocation } from './live-location';

export default function LiveTripLocation() {
  const [status, setStatus] = useState('Getting live GPS for trip photos…');
  useEffect(() => watchTripLocation(setStatus), []);
  return <small role="status" style={{display:'block', marginBlock:8, color:'var(--secondary)'}}>{status}</small>;
}
