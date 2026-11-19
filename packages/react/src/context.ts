import { createContext } from 'react';
import type { UncageStore } from './store.js';

export const UncageStoreContext = createContext<UncageStore | null>(null);
