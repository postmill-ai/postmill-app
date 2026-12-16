import { brand } from '@postmill-ai/helpers/brand';

export function BrandLinks() {
  return (
    <details className="fixed bottom-1 right-2 z-50 rounded bg-white px-2 py-1 text-xs text-gray-900 shadow">
      <summary className="cursor-pointer">About {brand.name} · Source</summary>
      <nav className="flex flex-col gap-2 p-2" aria-label="Legal and support">
        <span>{brand.company} · Based on Postmill</span>
        <a href={brand.source}>Download deployed source (AGPL-3.0)</a>
        <a href={brand.terms}>Terms</a>
        <a href={brand.privacy}>Privacy</a>
        <a href={brand.origin + '/retention'}>Data retention</a>
        <a href={brand.origin + '/deletion'}>Account deletion</a>
        <a href={brand.origin + '/refunds'}>Refunds</a>
        <a href={'mailto:' + brand.support}>Support</a>
      </nav>
    </details>
  );
}
