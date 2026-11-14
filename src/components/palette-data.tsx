'use client';

import { createContext, useContext } from 'react';
import type { PaletteData } from '@/app/actions';

const Ctx = createContext<PaletteData>({ projects: [], categories: [], accounts: [], contracts: [] });
export const PaletteProvider = Ctx.Provider;
/** The names every picker needs (projects, categories, accounts, contracts), loaded once by the shell. */
export const usePalette = () => useContext(Ctx);
