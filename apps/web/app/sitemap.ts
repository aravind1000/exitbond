import type { MetadataRoute } from 'next';
export default function sitemap(): MetadataRoute.Sitemap {
  const origin = process.env.PUBLIC_ORIGIN;
  if (!origin) return [];
  return [
    '',
    'product',
    'how-it-works',
    'vendors',
    'customers',
    'pricing',
    'security',
    'docs',
    'about',
    'contact',
    'status',
    'privacy',
    'terms',
    'acceptable-use',
    'cookies',
    'vulnerability-reporting',
  ].map((path) => ({ url: origin + '/' + path, changeFrequency: 'monthly', priority: path ? 0.6 : 1 }));
}
