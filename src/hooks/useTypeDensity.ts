import { useSyncExternalStore } from 'react';
import {
  currentTypeDensity,
  onTypeDensityChange,
  type TypeDensity,
} from '../lib/typeDensity';

export function useTypeDensity(): TypeDensity {
  return useSyncExternalStore(onTypeDensityChange, currentTypeDensity);
}
