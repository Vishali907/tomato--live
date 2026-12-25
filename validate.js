import { z } from 'zod';
import { notFound } from './errors.js';

export const point = z.object({
  lat: z.number().min(-85).max(85),
  lng: z.number().min(-180).max(180),
});

export const uuid = (value, what = 'Resource') => {
  if (!z.uuid().safeParse(value).success) throw notFound(what);
  return value;
};
