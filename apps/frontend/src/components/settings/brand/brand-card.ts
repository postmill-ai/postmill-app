import type { Brand } from './use-brands';

export interface BrandCardFile {
  id: string;
  path: string;
  name: string;
}

export const getBrandCardLogoId = (brand: Brand) => {
  const ids = brand.logoFileIds || [];
  const main = brand.logoRoles?.find((assignment) => assignment.role === 'main' && ids.includes(assignment.fileId));
  return main?.fileId || ids[0];
};

export const getBrandPrimaryFont = (brand: Brand) =>
  brand.fontFamilies?.[0] || brand.customFonts?.[0]?.family;

export const getBrandFontCount = (brand: Brand) => new Set([
  ...(brand.fontFamilies || []),
  ...(brand.customFonts || []).map((font) => font.family),
].map((family) => family.trim().toLowerCase()).filter(Boolean)).size;

export const getBrandInitials = (name: string) => {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? `${words[0][0]}${words[words.length - 1][0]}` : name.trim().slice(0, 2)).toUpperCase() || '?';
};
