import { brand } from '../libraries/helpers/src/brand.ts';

function placeholder(host) {
  return !host.includes('.') || /(^|\.)(invalid|localhost|test|example|example\.(com|net|org)|postmill\.ai)$/i.test(host.replace(/\.$/, ''));
}

const failed = ['origin', 'api', 'docs', 'terms', 'privacy', 'source']
  .filter(key => placeholder(new URL(brand[key]).hostname));
if (placeholder(brand.support.split('@')[1])) failed.push('support');
if (new Set([brand.terms, brand.privacy, brand.source]).size !== 3) failed.push('distinct policy and source links');
if (failed.length) {
  console.error('Release blocked. Configure ' + failed.join(', '));
  process.exitCode = 1;
}
