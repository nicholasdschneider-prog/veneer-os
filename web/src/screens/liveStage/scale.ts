import type { CSSProperties } from 'react';
import { TV_SCALE } from '../callHud/tvScreen';

/** The TV scale, with a floor so the smallest text stays readable on an iPad or phone. */
const scale = TV_SCALE as Record<string, string>;
export const STAGE_SCALE = { ...scale, '--text-sm': `max(15px, ${scale['--text-sm']})`, '--text-base': `max(16px, ${scale['--text-base']})` } as CSSProperties;
