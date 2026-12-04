export interface StoreCategory {
  slug: string;
  name: string;
  parent: string | null;
  depth: number;
}

export interface StoreLicenseType {
  type: 'non_exclusive' | 'limited_run' | 'exclusive' | string;
  copies: string;
  editionLimit: { min: number; max: number } | null;
  conflictsWith: string[];
  mustCostMoreThanOthers: boolean;
  text: string;
}

export interface StoreTerms {
  sellerAgreement: { version: string; title: string; url: string };
  license: { version: string; title: string; types: StoreLicenseType[] };
  offers: { min: number; max: number };
  currency: string;
  price: { freeAllowed: boolean; minPaidCents: number; maxCents: number };
  commissionBps: number;
  limits: { tags: { perTemplate: number; maxLength: number } };
}

export interface OfferDraft {
  selected: boolean;
  price: string;
  editionLimit: string;
}

export interface SellDesignPreflight {
  jobReady: boolean;
  jobError?: string;
  docVersion: number;
  mode: 'image' | 'video';
  outputs: Array<{
    id: string;
    name?: string;
    formatId?: string;
    width: number;
    height: number;
    pageCount: number;
  }>;
  rights: {
    stock: boolean;
    customFonts: boolean;
    fontFamilies: string[];
    externalHosts: string[];
  };
  missingAssets: string[];
  videoExports: { required: number; available: number | null };
}

export const sellPreflightIssue = (preflight: SellDesignPreflight) => {
  if (!preflight.jobReady) return 'job_not_ready';
  if (preflight.missingAssets.length > 0) return 'missing_assets';
  if (
    preflight.mode === 'video' &&
    preflight.videoExports.available !== null &&
    preflight.videoExports.available < preflight.videoExports.required
  ) return 'video_allowance';
  return null;
};

export const categoryBreadcrumbs = (categories: StoreCategory[]) => {
  const bySlug = new Map(categories.map((category) => [category.slug, category]));
  const labels = new Map<string, string>();
  const rootFor = (slug: string) => {
    let current = bySlug.get(slug);
    while (current?.parent) current = bySlug.get(current.parent);
    return current?.slug || slug;
  };
  const breadcrumb = (slug: string): string => {
    const existing = labels.get(slug);
    if (existing) return existing;
    const category = bySlug.get(slug);
    if (!category) return slug;
    const parent = category.parent ? breadcrumb(category.parent) : '';
    const label = parent ? `${parent} › ${category.name}` : category.name;
    labels.set(slug, label);
    return label;
  };
  return { bySlug, rootFor, breadcrumb };
};

export const toggleCategory = (
  selected: string[],
  slug: string,
  categories: StoreCategory[],
  perTree: number
) => {
  if (selected.includes(slug)) return selected.filter((item) => item !== slug);
  const { bySlug, rootFor } = categoryBreadcrumbs(categories);
  const root = rootFor(slug);
  const isAncestor = (ancestor: string, descendant: string) => {
    let current = bySlug.get(descendant);
    while (current?.parent) {
      if (current.parent === ancestor) return true;
      current = bySlug.get(current.parent);
    }
    return false;
  };
  const next = selected.filter((item) =>
    rootFor(item) !== root || (!isAncestor(item, slug) && !isAncestor(slug, item))
  );
  if (next.filter((item) => rootFor(item) === root).length >= perTree) return selected;
  return [...next, slug];
};

export const priceToCents = (value: string) => {
  if (!value.trim() || !/^\d+(?:\.\d{0,2})?$/.test(value.trim())) return null;
  const cents = Math.round(Number(value) * 100);
  return Number.isSafeInteger(cents) ? cents : null;
};

export const sellerNetCents = (priceCents: number, commissionBps: number) =>
  Math.round(priceCents * (10000 - commissionBps) / 10000);

export const validateOfferDrafts = (
  drafts: Record<string, OfferDraft>,
  terms: StoreTerms
) => {
  const selected = terms.license.types.filter((type) => drafts[type.type]?.selected);
  if (selected.length < terms.offers.min || selected.length > terms.offers.max) return 'offer_count';
  const prices: Array<{ type: string; priceCents: number; editionLimit?: number }> = [];
  for (const type of selected) {
    if (type.conflictsWith.some((conflict) => selected.some((other) => other.type === conflict))) return 'offer_conflict';
    const draft = drafts[type.type];
    const priceCents = priceToCents(draft.price);
    if (priceCents === null || priceCents > terms.price.maxCents) return 'price_invalid';
    if (priceCents > 0 && priceCents < terms.price.minPaidCents) return 'price_floor';
    if (priceCents === 0 && !terms.price.freeAllowed) return 'free_unavailable';
    let editionLimit: number | undefined;
    if (type.editionLimit) {
      editionLimit = Number(draft.editionLimit);
      if (!Number.isInteger(editionLimit) || editionLimit < type.editionLimit.min || editionLimit > type.editionLimit.max) return 'edition_invalid';
    }
    prices.push({ type: type.type, priceCents, ...(editionLimit === undefined ? {} : { editionLimit }) });
  }
  for (const type of selected.filter((item) => item.mustCostMoreThanOthers)) {
    const own = prices.find((price) => price.type === type.type)!.priceCents;
    if (prices.some((price) => price.type !== type.type && own <= price.priceCents)) return 'buyout_price';
  }
  return prices;
};

export const money = (cents: number, currency = 'usd') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format(cents / 100);
