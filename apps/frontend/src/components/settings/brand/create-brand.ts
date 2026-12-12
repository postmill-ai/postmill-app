import type { BrandLogoFileEntry, BrandPaletteEntry } from '@postmill-ai/nestjs-libraries/brands/brand-kit';
import type { Brand } from './use-brands';

export interface CreateBrandInput {
  name: string;
  palette?: Array<string | BrandPaletteEntry>;
  logoFileIds?: Array<string | BrandLogoFileEntry>;
}

type BrandFetch = (url: string, options?: RequestInit) => Promise<Response>;

export const createBrand = async (fetch: BrandFetch, input: CreateBrandInput, fallbackMessage: string): Promise<Brand> => {
  const response = await fetch('/brands', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.message || fallbackMessage);
  }
  return response.json();
};
