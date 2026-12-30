import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../../../assets/site.js', import.meta.url), 'utf8');
const initializer = source.slice(source.indexOf('function initFeaturedAuthor()'), source.indexOf('\nfunction resolvePublicApiBase()'));
const tick = () => new Promise(resolve => setImmediate(resolve));

function spotlight(response) {
  const nodes = new Map();
  const names = ['portrait', 'portrait-caption', 'book-cover', 'book-title', 'book-heading', 'name', 'title', 'intro', 'bio', 'cta', 'socials'];
  for (const name of names) {
    const classes = new Set(['has-image']);
    nodes.set(name, { hidden: false, textContent: '', innerHTML: '', children: [],
      removeAttribute(key) { delete this[key]; },
      closest() { return { classList: { toggle(key, on) { if (on) classes.add(key); else classes.delete(key); } } }; },
    });
  }
  Object.assign(nodes.get('portrait'), { src: '/assets/photos/horace-and-roy-hatcher.png' });
  Object.assign(nodes.get('book-cover'), { src: '/assets/books/pyrion-origins-of-pyramid-man.png' });
  Object.assign(nodes.get('name'), { textContent: 'Horace Benson Hatcher & Roy Hatcher' });
  Object.assign(nodes.get('cta'), { href: 'https://shop.nu-beings.com/product/pyrion/', textContent: 'View on Nu-Beings' });
  const section = { hidden: false, querySelector(selector) { return nodes.get(selector.slice('[data-featured-author-'.length, -1)) || null; } };
  const context = { document: { querySelector: () => section }, resolvePublicApiBase: () => 'https://example.org',
    fetch: async () => { if (response instanceof Error) throw response; return { json: async () => response }; },
    escapeHtmlSponsor: value => String(value),
    window: { setInterval() { throw new Error('Real author photographs must not rotate into placeholders'); } },
  };
  vm.runInNewContext(initializer + '\ninitFeaturedAuthor();', context);
  return nodes;
}

test('the approved Spotlight stays visible when no admin feature is published or the API is unavailable', async () => {
  for (const response of [{ ok: true, author: null }, new Error('Offline'), { ok: true, author: { name: 'Spotlight Coming Soon' } }]) {
    const nodes = spotlight(response); await tick();
    assert.equal(nodes.get('name').textContent, 'Horace Benson Hatcher & Roy Hatcher');
    assert.equal(nodes.get('portrait').src, '/assets/photos/horace-and-roy-hatcher.png');
    assert.equal(nodes.get('book-cover').src, '/assets/books/pyrion-origins-of-pyramid-man.png');
    assert.equal(nodes.get('cta').href, 'https://shop.nu-beings.com/product/pyrion/');
    assert.equal(nodes.get('cta').hidden, false);
  }
});

test('publishing a future admin feature replaces the text and both images together', async () => {
  const nodes = spotlight({ ok: true, author: { name: 'Next author', title: 'Featured Author', shortIntro: 'Introduction', biography: 'Biography',
    portraitUrl: '/media/authors/next.png', portraitAlt: 'Next author portrait', bookImageUrl: '/media/authors/book.png', bookImageAlt: 'Next book',
    ctaLabel: 'Read more', ctaUrl: 'https://example.org/book' } });
  await tick();
  assert.equal(nodes.get('name').textContent, 'Next author');
  assert.equal(nodes.get('portrait').src, '/media/authors/next.png');
  assert.equal(nodes.get('portrait').alt, 'Next author portrait');
  assert.equal(nodes.get('book-cover').src, '/media/authors/book.png');
  assert.equal(nodes.get('book-cover').alt, 'Next book');
  assert.equal(nodes.get('book-heading').hidden, true);
  assert.equal(nodes.get('cta').href, 'https://example.org/book');
});

test('future features cannot inherit the PYRION images or purchase link when they omit their own', async () => {
  const nodes = spotlight({ ok: true, author: { name: 'Next author', ctaUrl: 'javascript:alert(1)' } });
  await tick();
  for (const name of ['portrait', 'book-cover']) {
    assert.equal(nodes.get(name).src, undefined);
    assert.equal(nodes.get(name).hidden, true);
  }
  assert.equal(nodes.get('cta').href, undefined);
  assert.equal(nodes.get('cta').hidden, true);
});
