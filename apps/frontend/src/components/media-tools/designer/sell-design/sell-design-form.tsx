'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { Checkbox } from '@postmill-ai/react/form/checkbox';
import { Input } from '@postmill-ai/react/form/input';
import { Textarea } from '@postmill-ai/react/form/textarea';
import { categoryBreadcrumbs, money, OfferDraft, priceToCents, SellDesignPreflight, sellPreflightIssue, sellerNetCents, StoreCategory, StoreTerms, toggleCategory, validateOfferDrafts } from './sell-design.utils';

const initialOfferDrafts = (terms: StoreTerms): Record<string, OfferDraft> =>
  Object.fromEntries(terms.license.types.map((type, index) => [type.type, {
    selected: index === 0,
    price: '',
    editionLimit: type.editionLimit ? String(type.editionLimit.min) : '',
  }]));

export const SellDesignForm = ({ store, options, storeOrigin, preflight, onDirtyChange, onCancel, onSubmitted }: {
  store: any;
  options: { terms: StoreTerms; categories: { categories: StoreCategory[]; limits: { perTree: number } } };
  storeOrigin: string;
  preflight: SellDesignPreflight;
  onDirtyChange?: (dirty: boolean) => void;
  onCancel: () => void;
  onSubmitted: (submission: any) => void;
}) => {
  const t = useT();
  const fetch = useFetch();
  const designName = store((state: any) => state.designName);
  const designId = store((state: any) => state.designId);
  const initialName = useRef(designName).current;
  const form = useForm({ defaultValues: { name: designName, description: '' } });
  const [step, setStep] = useState(0);
  const [categories, setCategories] = useState<string[]>([]);
  const [categorySearch, setCategorySearch] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [suggestions, setSuggestions] = useState<Array<{ slug: string; label: string }>>([]);
  const [agreement, setAgreement] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState('');
  const terms = options.terms;
  const pristineDrafts = useMemo(() => initialOfferDrafts(terms), [terms]);
  const [drafts, setDrafts] = useState<Record<string, OfferDraft>>(() => initialOfferDrafts(terms));
  const allCategories = options.categories.categories;
  const steps = [
    t('sell_step_details', 'Details'),
    t('sell_step_categories', 'Categories'),
    t('sell_step_pricing', 'Pricing'),
    t('sell_step_review', 'Review'),
  ];
  const { breadcrumb } = useMemo(() => categoryBreadcrumbs(allCategories), [allCategories]);
  const categoryResults = useMemo(() => {
    const query = categorySearch.trim().toLowerCase();
    const matches = allCategories.filter((category) => category.depth > 0 && (!query || breadcrumb(category.slug).toLowerCase().includes(query)));
    return { items: matches.slice(0, 100), total: matches.length };
  }, [allCategories, breadcrumb, categorySearch]);
  const selectedOffers = validateOfferDrafts(drafts, terms);
  const preflightIssue = sellPreflightIssue(preflight);
  const currentPreflightError = preflightIssue ? preflightError(preflightIssue, preflight, t) : '';
  const watchedName = form.watch('name');
  const watchedDescription = form.watch('description');
  const dirty = !submitted && (
    watchedName !== initialName ||
    !!watchedDescription ||
    categories.length > 0 ||
    !!categorySearch ||
    tags.length > 0 ||
    !!tagInput ||
    agreement ||
    JSON.stringify(drafts) !== JSON.stringify(pristineDrafts)
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    const query = tagInput.trim();
    if (!query) {
      setSuggestions([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`/template-store/tags?q=${encodeURIComponent(query)}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!response.ok) {
          setSuggestions([]);
          return;
        }
        const body = await response.json();
        if (!controller.signal.aborted) setSuggestions(Array.isArray(body.tags) ? body.tags : []);
      } catch (cause) {
        if (!controller.signal.aborted && (cause as Error).name !== 'AbortError') setSuggestions([]);
      }
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [fetch, tagInput]);

  const addTag = (value: string) => {
    const next = value.trim();
    if (!next) return;
    if (tags.length >= terms.limits.tags.perTemplate) return setError(t('sell_tag_limit', 'You have reached the tag limit.'));
    if (next.length > terms.limits.tags.maxLength) return setError(t('sell_tag_length', 'A tag is longer than the store allows.'));
    if (!tags.includes(next)) setTags([...tags, next]);
    setTagInput('');
    setSuggestions([]);
    setError('');
  };
  const chooseCategory = (slug: string) => {
    const next = toggleCategory(categories, slug, allCategories, options.categories.limits.perTree);
    if (next === categories && !categories.includes(slug)) setError(t('sell_category_limit', 'This category tree has reached its selection limit.'));
    else setError('');
    setCategories(next);
  };
  const nextStep = () => {
    setError('');
    if (step === 0 && !form.getValues('name').trim()) return setError(t('sell_name_required', 'Add a public listing name.'));
    if (step === 1 && categories.length === 0) return setError(t('sell_category_required', 'Choose at least one category.'));
    if (step === 2 && typeof selectedOffers === 'string') return setError(offerError(selectedOffers, t));
    setStep((current) => Math.min(3, current + 1));
  };
  const submit = async () => {
    if (submittingRef.current) return;
    if (currentPreflightError) return setError(currentPreflightError);
    if (!agreement) return setError(t('sell_agreement_required', 'Read and accept the Seller Agreement and rights confirmation.'));
    if (typeof selectedOffers === 'string') {
      setStep(2);
      return setError(offerError(selectedOffers, t));
    }
    submittingRef.current = true;
    setSubmitting(true);
    setError('');
    try {
      const response = await fetch(`/template-store/submissions/${preflight.mode}`, {
        method: 'POST',
        body: JSON.stringify({
          designId,
          name: form.getValues('name').trim(),
          description: form.getValues('description').trim() || undefined,
          categories,
          tags: tags.length ? tags : undefined,
          offers: selectedOffers.map((offer) => ({ licenseType: offer.type, priceCents: offer.priceCents, ...(offer.editionLimit === undefined ? {} : { editionLimit: offer.editionLimit }) })),
          sellerAgreementVersion: terms.sellerAgreement.version,
        }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error_description || body?.message || t('sell_submit_failed', 'The store refused this submission. Review the listing and try again.'));
      setSubmitted(true);
      onDirtyChange?.(false);
      onSubmitted(body);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <FormProvider {...form}>
      <div className="h-full min-h-[420px] mobile:min-h-0 flex flex-col">
        <ol className="grid grid-cols-4 gap-[4px] shrink-0" aria-label={t('sell_intake_steps', 'Listing intake steps')}>
          {steps.map((label, index) => (
            <li key={label} className={`pt-[8px] border-t-2 text-[11px] ${index === step ? 'border-btnPrimary text-textColor font-[600]' : index < step ? 'border-(--positive)/60 text-newTableText' : 'border-newTableBorder text-newTableText'}`}>
              {index + 1}. {label}
            </li>
          ))}
        </ol>
        <div className="flex-1 min-h-0 overflow-y-auto py-[22px]">
          {step === 0 && (
            <section>
              <h2 className="text-[22px] font-[700] tracking-[-0.02em] text-textColor">{t('sell_details_title', 'Tell shoppers what this design is for')}</h2>
              <p className="mt-[7px] mb-[20px] max-w-[60ch] text-[13px] leading-[1.6] text-newTableText">{t('sell_details_description', 'The listing name and description are public. They do not rename your saved design.')}</p>
              <div className="flex flex-col gap-[16px]">
                <Input name="name" label={t('sell_listing_name', 'Listing name')} aria-label={t('sell_listing_name', 'Listing name')} placeholder={t('sell_listing_name_placeholder', 'Summer coffee promotion')} />
                <div>
                  <Textarea name="description" maxLength={2000} label={t('sell_description_label', 'Description (optional)')} placeholder={t('sell_description_placeholder', 'Describe the content, editable formats and intended use.')} />
                  <div className="mt-[4px] text-end text-[11px] text-newTableText">{(watchedDescription || '').length}/2000</div>
                </div>
              </div>
              <div className="mt-[20px] border-t border-newTableBorder pt-[14px]">
                <div className="text-[12px] font-[600] text-textColor">{t('sell_derived_formats', 'Formats derived from your design')}</div>
                <div className="mt-[8px] flex flex-wrap gap-[7px]">
                  {preflight.outputs.map((output) => <span key={output.id} className="rounded-full border border-newTableBorder px-[9px] py-[4px] text-[11px] text-newTableText">{output.name || output.formatId || `${output.width}×${output.height}`}</span>)}
                </div>
              </div>
            </section>
          )}
          {step === 1 && (
            <section>
              <h2 className="text-[22px] font-[700] tracking-[-0.02em] text-textColor">{t('sell_categories_title', 'Help the right shoppers find it')}</h2>
              <p className="mt-[7px] mb-[16px] text-[13px] leading-[1.6] text-newTableText">{t('sell_categories_description', 'Choose the most specific true categories. Each tree answers a different question; breadcrumbs distinguish duplicate names.')}</p>
              <Input disableForm name="categorySearch" label={t('sell_category_search', 'Search categories')} aria-label={t('sell_category_search', 'Search categories')} value={categorySearch} onChange={(event) => setCategorySearch(event.target.value)} />
              {categories.length > 0 && <div className="mt-[10px] flex flex-wrap gap-[6px]">{categories.map((slug) => <Button key={slug} secondary className="h-[30px] px-[10px] text-[11px]" onClick={() => chooseCategory(slug)}>{breadcrumb(slug)} ×</Button>)}</div>}
              <div className="mt-[12px] max-h-[230px] overflow-y-auto border-y border-newTableBorder py-[6px]" role="group" aria-label={t('sell_category_options', 'Category options')}>
                {categoryResults.items.map((category) => {
                  const selected = categories.includes(category.slug);
                  return (
                    <button key={category.slug} type="button" aria-pressed={selected} onClick={() => chooseCategory(category.slug)} className={`w-full text-start px-[10px] py-[7px] rounded-[6px] text-[12px] leading-[1.45] ${selected ? 'bg-btnPrimary/10 text-btnPrimaryAccent' : 'text-textColor hover:bg-boxHover'}`} style={{ paddingInlineStart: `${10 + (category.depth - 1) * 12}px` }}>
                      {breadcrumb(category.slug)}
                    </button>
                  );
                })}
              </div>
              {categoryResults.total > 100 && <div className="mt-[6px] text-[11px] text-newTableText">{t('sell_category_search_hint', 'Showing the first 100 matches. Search to narrow the list.')}</div>}
              <div className="mt-[18px]">
                <Input disableForm name="tags" label={t('sell_tags_label', 'Tags (optional)')} aria-label={t('sell_tags_label', 'Tags (optional)')} placeholder={t('sell_tags_placeholder', 'Type a tag and press Enter')} value={tagInput} onChange={(event) => setTagInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addTag(tagInput); } }} />
                <div className="mt-[8px] flex flex-wrap gap-[6px]">
                  {tags.map((tag) => <Button key={tag} secondary className="h-[29px] px-[10px] text-[11px]" onClick={() => setTags(tags.filter((item) => item !== tag))}>{tag} ×</Button>)}
                  {tagInput && suggestions.filter((item) => !tags.includes(item.label)).slice(0, 5).map((item) => <Button key={item.slug} secondary className="h-[29px] px-[10px] text-[11px]" onClick={() => addTag(item.label)}>+ {item.label}</Button>)}
                </div>
                <div className="mt-[5px] text-[11px] text-newTableText">{t('sell_tag_count', '{{count}} of {{max}} tags. Suggestions are optional; new words are welcome.', { count: tags.length, max: terms.limits.tags.perTemplate })}</div>
              </div>
            </section>
          )}
          {step === 2 && (
            <section>
              <h2 className="text-[22px] font-[700] tracking-[-0.02em] text-textColor">{t('sell_pricing_title', 'Choose how shoppers can license it')}</h2>
              <p className="mt-[7px] mb-[16px] text-[13px] leading-[1.6] text-newTableText">{t('sell_pricing_description', 'Each offer has its own price. The store commission is shown before you submit; enter 0 only if you intend a free offer.')}</p>
              <div className="flex flex-col gap-[12px]">
                {terms.license.types.map((type) => {
                  const draft = drafts[type.type];
                  const conflict = type.conflictsWith.some((item) => drafts[item]?.selected);
                  const priceCents = priceToCents(draft.price) ?? 0;
                  return (
                    <div key={type.type} className={`border rounded-[8px] p-[14px] ${draft.selected ? 'border-btnPrimary bg-btnPrimary/5' : 'border-newTableBorder'}`}>
                      <div className="flex items-start justify-between gap-[12px]">
                        <div><div className="text-[14px] font-[650] text-textColor">{licenseLabel(type.type, t)}</div><div className="mt-[3px] text-[11px] text-newTableText">{copiesLabel(type.copies, t)} · {type.mustCostMoreThanOthers ? t('sell_buyout_hint', 'Ends future sales; earlier purchases stay licensed') : t('sell_license_hint', 'Buyer receives the editable design under this licence')}</div></div>
                        <Button secondary={!draft.selected} disabled={!draft.selected && conflict} className="h-[32px] px-[12px] text-[11px]" onClick={() => setDrafts({ ...drafts, [type.type]: { ...draft, selected: !draft.selected } })}>{draft.selected ? t('selected', 'Selected') : conflict ? t('sell_conflicts', 'Conflicts') : t('sell_add_offer', 'Add offer')}</Button>
                      </div>
                      {draft.selected && (
                        <div className="mt-[12px] grid grid-cols-2 mobile:grid-cols-1 gap-[12px]">
                          <Input disableForm name={`price-${type.type}`} label={t('sell_price_currency', 'Price ({{currency}})', { currency: terms.currency.toUpperCase() })} aria-label={t('sell_price_currency', 'Price ({{currency}})', { currency: terms.currency.toUpperCase() })} placeholder="0.00" value={draft.price} onChange={(event) => setDrafts({ ...drafts, [type.type]: { ...draft, price: event.target.value } })} />
                          {type.editionLimit && <Input disableForm name={`edition-${type.type}`} label={t('sell_edition_limit', 'Number of copies')} aria-label={t('sell_edition_limit', 'Number of copies')} value={draft.editionLimit} onChange={(event) => setDrafts({ ...drafts, [type.type]: { ...draft, editionLimit: event.target.value } })} />}
                          <div className="col-span-2 mobile:col-span-1 text-[12px] text-newTableText">{t('sell_earnings', 'Buyer pays {{price}} · Store commission {{commission}}% · You earn approximately {{net}}', { price: money(priceCents, terms.currency), commission: terms.commissionBps / 100, net: money(sellerNetCents(priceCents, terms.commissionBps), terms.currency) })}</div>
                          <details className="col-span-2 mobile:col-span-1 text-[12px] text-newTableText"><summary className="cursor-pointer text-btnPrimaryAccent">{t('sell_read_license', 'Read the full licence')}</summary><div lang="en" dir="ltr" className="mt-[8px] max-h-[180px] overflow-y-auto whitespace-pre-wrap leading-[1.6]">{type.text}</div></details>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          {step === 3 && (
            <section>
              <h2 className="text-[22px] font-[700] tracking-[-0.02em] text-textColor">{t('sell_review_title', 'Review the listing and your rights')}</h2>
              <p className="mt-[7px] mb-[16px] text-[13px] leading-[1.6] text-newTableText">{t('sell_review_description', 'This is the exact saved design and these are the exact terms that will be submitted for operator review.')}</p>
              <dl className="grid grid-cols-[110px_1fr] gap-y-[10px] gap-x-[12px] border-y border-newTableBorder py-[14px] text-[12px]">
                <dt className="text-newTableText">{t('sell_listing_name', 'Listing name')}</dt><dd className="text-textColor">{form.getValues('name')}</dd>
                <dt className="text-newTableText">{t('sell_description_review', 'Description')}</dt><dd className="whitespace-pre-wrap text-textColor">{form.getValues('description') || t('sell_none', 'None')}</dd>
                <dt className="text-newTableText">{t('sell_categories_label', 'Categories')}</dt><dd className="text-textColor">{categories.map(breadcrumb).join(', ')}</dd>
                <dt className="text-newTableText">{t('sell_tags_review', 'Tags')}</dt><dd className="text-textColor">{tags.join(', ') || t('sell_none', 'None')}</dd>
                <dt className="text-newTableText">{t('sell_offers_review', 'Offers')}</dt><dd className="text-textColor">{Array.isArray(selectedOffers) ? selectedOffers.map((offer) => <div key={offer.type}>{licenseLabel(offer.type, t)} {money(offer.priceCents, terms.currency)}{offer.editionLimit === undefined ? '' : ` · ${copyCountLabel(offer.editionLimit, t)}`} · {t('sell_review_earnings', 'You earn approximately {{net}}', { net: money(sellerNetCents(offer.priceCents, terms.commissionBps), terms.currency) })}</div>) : t('sell_none', 'None')}</dd>
                <dt className="text-newTableText">{t('sell_formats_review', 'Formats')}</dt><dd className="text-textColor">{preflight.outputs.map((output) => <div key={output.id}>{output.name || output.formatId || `${output.width}×${output.height}`} · {output.width}×{output.height} · {pageCountLabel(output.pageCount, t)}</div>)}</dd>
                <dt className="text-newTableText">{t('sell_doc_version', 'Document version')}</dt><dd className="text-textColor">{preflight.docVersion}</dd>
                {preflight.mode === 'video' && <><dt className="text-newTableText">{t('sell_video_allowance_label', 'Video exports')}</dt><dd className="text-textColor">{preflight.videoExports.available === null ? t('sell_video_allowance_unknown', '{{required}} required · no export limit', { required: preflight.videoExports.required }) : t('sell_video_allowance', '{{required}} required · {{available}} available', { required: preflight.videoExports.required, available: preflight.videoExports.available })}</dd></>}
                <dt className="text-newTableText">{t('sell_stock_assets', 'Stock assets')}</dt><dd className="text-textColor">{preflight.rights.stock ? t('sell_yes', 'Yes') : t('sell_no', 'No')}</dd>
                <dt className="text-newTableText">{t('sell_custom_fonts', 'Custom fonts')}</dt><dd className="text-textColor">{preflight.rights.customFonts ? t('sell_custom_fonts_list', 'Yes: {{families}}', { families: preflight.rights.fontFamilies.join(', ') || t('sell_font_names_unavailable', 'family names unavailable') }) : t('sell_no', 'No')}</dd>
                <dt className="text-newTableText">{t('sell_external_hosts', 'External hosts')}</dt><dd className="text-textColor">{preflight.rights.externalHosts.join(', ') || t('sell_none', 'None')}</dd>
              </dl>
              <div className="mt-[14px] flex flex-wrap gap-x-[14px] gap-y-[6px]">{[0, 1, 2].map((index) => <Button key={index} secondary className="h-[28px] px-[9px] text-[11px]" onClick={() => setStep(index)}>{t('sell_edit_step', 'Edit {{step}}', { step: steps[index] })}</Button>)}</div>
              {currentPreflightError && <div role="alert" className="mt-[16px] rounded-[8px] border border-dangerText/40 bg-dangerText/10 p-[13px] text-[12px] leading-[1.65] text-dangerText">{currentPreflightError}</div>}
              {(preflight.rights.stock || preflight.rights.externalHosts.length > 0 || preflight.rights.customFonts) && <div className="mt-[16px] rounded-[8px] border border-priorityMedium/40 bg-priorityMedium/5 p-[13px] text-[12px] leading-[1.65] text-newTableText">{t('sell_rights_warning', 'Review includes rights-sensitive content. Confirm that stock assets, custom fonts and externally hosted media may lawfully be redistributed to buyers. The operator may reject designs that cannot be resold.')}</div>}
              {preflight.mode === 'video' && <div className="mt-[14px] text-[12px] leading-[1.6] text-newTableText">{preflight.videoExports.required === 1 ? t('sell_video_credit_one', 'Rendering 1 output uses 1 video-export credit. Temporary submission renders are removed after intake and do not remain in Files.') : t('sell_video_credits', 'Rendering {{count}} outputs uses {{count}} video-export credits. Temporary submission renders are removed after intake and do not remain in Files.', { count: preflight.videoExports.required })}</div>}
              <div className="mt-[18px] rounded-[8px] border border-newTableBorder p-[14px]">
                <a href={new URL(terms.sellerAgreement.url, storeOrigin).toString()} target="_blank" rel="noreferrer" className="text-[13px] font-[600] text-btnPrimaryAccent hover:underline" lang="en" dir="ltr">{terms.sellerAgreement.title} · {terms.sellerAgreement.version}</a>
                <div className="mt-[12px] text-[12px] leading-[1.6] text-textColor">
                  <Checkbox disableForm name="sellerAgreement" checked={agreement} variant={agreement ? 'default' : 'hollow'} onChange={(event) => setAgreement(event.target.value)} label={t('sell_agree', 'I have read and accept the Seller Agreement, and I have the right to sell and redistribute every asset and font in this design.')} />
                </div>
              </div>
            </section>
          )}
        </div>
        {error && <div role="alert" className="mb-[12px] rounded-[6px] bg-dangerText/10 px-[12px] py-[9px] text-[12px] text-dangerText">{error}</div>}
        <footer className="flex items-center justify-between gap-[12px] border-t border-newTableBorder pt-[16px] shrink-0">
          <Button secondary onClick={step === 0 ? onCancel : () => { setError(''); setStep(step - 1); }}>{step === 0 ? t('cancel', 'Cancel') : t('back', 'Back')}</Button>
          <div className="text-[11px] text-newTableText mobile:hidden">{t('sell_draft_note', 'Your entries stay here while you move between steps.')}</div>
          {step < 3 ? <Button onClick={nextStep}>{t('continue', 'Continue')}</Button> : <Button loading={submitting} disabled={!!currentPreflightError || submitting} onClick={submit}>{t('sell_submit', 'Submit for review')}</Button>}
        </footer>
      </div>
    </FormProvider>
  );
};

const licenseLabel = (type: string, t: ReturnType<typeof useT>) => type === 'non_exclusive'
  ? t('sell_license_standard', 'Standard licence')
  : type === 'limited_run'
    ? t('sell_license_limited', 'Limited run')
    : type === 'exclusive'
      ? t('sell_license_exclusive', 'Exclusive buyout')
      : type;

const copiesLabel = (copies: string, t: ReturnType<typeof useT>) => copies === 'unlimited'
  ? t('sell_copies_unlimited', 'Unlimited copies')
  : copies === 'limited'
    ? t('sell_copies_limited', 'Limited copies')
    : copies === 'one'
      ? t('sell_copy_one', '1 copy')
      : copies;

// Above one, these use the grammar-safe label form. Interpolate with `replace`
// rather than passing `count`, which would make i18next pick the `_one` form
// for Russian numbers like 21 and print "1 copy".
export const copyCountLabel = (count: number, t: ReturnType<typeof useT>) => count === 1
  ? t('sell_copy_count_one', '1 copy')
  : t('sell_copy_count', '{{count}} copies', { replace: { count } });

export const pageCountLabel = (count: number, t: ReturnType<typeof useT>) => count === 1
  ? t('sell_page_count_one', '1 page')
  : t('sell_page_count', '{{count}} pages', { replace: { count } });

const preflightError = (issue: NonNullable<ReturnType<typeof sellPreflightIssue>>, preflight: SellDesignPreflight, t: ReturnType<typeof useT>) => {
  if (issue === 'job_not_ready') return t('sell_job_not_ready', 'This design is not ready to submit yet.');
  if (issue === 'missing_assets') return t('sell_missing_assets', 'Resolve missing assets before submitting: {{assets}}', { assets: preflight.missingAssets.join(', ') });
  return t('sell_video_allowance_shortfall', 'This submission needs {{required}} video exports, but only {{available}} are available. Free an export allowance or remove formats before submitting.', { required: preflight.videoExports.required, available: preflight.videoExports.available ?? 0 });
};

const offerError = (code: string, t: ReturnType<typeof useT>) => ({
  offer_count: t('sell_offer_count', 'Choose at least one licence offer.'),
  offer_conflict: t('sell_offer_conflict', 'These licence types cannot be offered together.'),
  price_invalid: t('sell_price_invalid', 'Enter a valid price with at most two decimal places.'),
  price_floor: t('sell_price_floor', 'A paid offer is below the store minimum. Use 0 for a free offer.'),
  free_unavailable: t('sell_free_unavailable', 'Free offers are not available.'),
  edition_invalid: t('sell_edition_invalid', 'Enter an edition size within the allowed range.'),
  buyout_price: t('sell_buyout_price', 'An exclusive buyout must cost more than every other offer.'),
} as Record<string, string>)[code] || code;
