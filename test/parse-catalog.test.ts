import { describe, expect, it } from 'vitest';
import { UnexpectedPageError } from '../src/goodreads/errors.js';
import { parseCatalogBookPage, parseCatalogSearchResults } from '../src/goodreads/parse-catalog.js';

describe('parseCatalogSearchResults', () => {
  it('parses complete search results and strips HTML from description snippets', () => {
    const payload = [
      {
        bookId: '900101',
        title: 'Clockwork Harbor (Tideborn, #1)',
        bookTitleBare: 'Clockwork Harbor',
        numPages: 412,
        avgRating: '4.35',
        ratingsCount: 18420,
        author: { name: 'Clara Voss' },
        description: {
          html: 'In a <i>sunken</i> port city,<br/>an engineer builds a <b>compass</b> of brass.',
          truncated: true,
        },
      },
      {
        bookId: 900102,
        title: '   ',
        bookTitleBare: 'Glass Lanterns',
        numPages: 280,
        avgRating: 3.92,
        ratingsCount: 0,
        author: { name: 'Mateo Lin' },
        description: {
          html: '   ',
          truncated: false,
        },
      },
    ];

    expect(parseCatalogSearchResults(payload)).toEqual([
      {
        bookId: '900101',
        title: 'Clockwork Harbor (Tideborn, #1)',
        author: 'Clara Voss',
        averageRating: 4.35,
        ratingsCount: 18420,
        pages: 412,
        descriptionSnippet: 'In a sunken port city, an engineer builds a compass of brass.',
        url: 'https://www.goodreads.com/book/show/900101',
      },
      {
        bookId: '900102',
        title: 'Glass Lanterns',
        author: 'Mateo Lin',
        averageRating: 3.92,
        ratingsCount: 0,
        pages: 280,
        descriptionSnippet: null,
        url: 'https://www.goodreads.com/book/show/900102',
      },
    ]);
  });

  it('handles missing or null fields and ignores malformed entries', () => {
    const payload = [
      null,
      'invalid-entry',
      { bookId: 'not-a-number', title: 'Broken Id' },
      { bookId: '900201', title: '' },
      {
        bookId: '900202',
        title: 'Silent Compass',
        numPages: 0,
        avgRating: '0.00',
        ratingsCount: -5,
        author: {},
        description: null,
      },
      {
        bookId: '900203',
        bookTitleBare: 'Northbound Fog',
        numPages: null,
        avgRating: null,
        ratingsCount: null,
      },
    ];

    expect(parseCatalogSearchResults(payload)).toEqual([
      {
        bookId: '900202',
        title: 'Silent Compass',
        author: '',
        averageRating: null,
        ratingsCount: null,
        pages: null,
        descriptionSnippet: null,
        url: 'https://www.goodreads.com/book/show/900202',
      },
      {
        bookId: '900203',
        title: 'Northbound Fog',
        author: '',
        averageRating: null,
        ratingsCount: null,
        pages: null,
        descriptionSnippet: null,
        url: 'https://www.goodreads.com/book/show/900203',
      },
    ]);
  });

  it('throws UnexpectedPageError when payload is not an array', () => {
    expect(() => parseCatalogSearchResults(null)).toThrow(UnexpectedPageError);
    expect(() => parseCatalogSearchResults({ results: [] })).toThrow(UnexpectedPageError);
    expect(() => parseCatalogSearchResults('not-an-array')).toThrow(UnexpectedPageError);
  });
});

describe('parseCatalogBookPage', () => {
  it('parses __NEXT_DATA__ and JSON-LD together including pre-1970 timestamps, series, genres, awards, and formatted description', () => {
    const editionPublishedMs = Date.UTC(2019, 4, 15);
    const firstPublishedMs = Date.UTC(1962, 8, 1);
    const awardMs = Date.UTC(1963, 7, 20);

    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Book',
      name: 'Starlight Foundry',
      bookFormat: 'Paperback',
      numberOfPages: 340,
      inLanguage: 'English',
      isbn: '9780000000101',
      awards: 'Fallback Award (1963)',
      author: [
        { '@type': 'Person', name: 'Nadia Okafor' },
        { '@type': 'Person', name: 'Nadia Okafor' },
        { '@type': 'Person', name: 'Henrik Solberg' },
      ],
      aggregateRating: {
        ratingValue: 4.1,
        ratingCount: 5000,
        reviewCount: 400,
      },
    };

    const nextData = {
      props: {
        pageProps: {
          apolloState: {
            ROOT_QUERY: {
              'getBookByLegacyId({"legacyId":"777001"})': { __ref: 'Book:kca-777001' },
            },
            'Book:kca-777001': {
              legacyId: '777001',
              title: 'Starlight Foundry',
              titleComplete: 'Starlight Foundry (Orbital Guild, #2)',
              description:
                'A <i>forgotten</i> smelter awakens.<br/><br/>Two archivists trace its <b>signal</b>.',
              bookGenres: [
                { genre: { name: 'Science Fiction' } },
                { genre: { name: 'Mystery' } },
                { genre: { name: 'Science Fiction' } },
              ],
              bookSeries: [
                { userPosition: '2', series: { __ref: 'Series:orbital-guild' } },
                { userPosition: null, series: { __ref: 'Series:deep-catalog' } },
              ],
              primaryContributorEdge: { node: { __ref: 'Contributor:1' } },
              secondaryContributorEdges: [
                { role: 'Author', node: { __ref: 'Contributor:2' } },
                { role: 'Introduction', node: { __ref: 'Contributor:3' } },
              ],
              work: { __ref: 'Work:kca-work-1' },
              details: {
                format: 'Hardcover',
                numPages: 384,
                publicationTime: editionPublishedMs,
                publisher: 'Northstar Press',
                isbn: '0000000101',
                isbn13: '9780000000102',
                language: { name: 'English' },
              },
            },
            'Series:orbital-guild': { title: 'Orbital Guild' },
            'Series:deep-catalog': { title: 'Deep Catalog' },
            'Contributor:1': { name: 'Nadia Okafor' },
            'Contributor:2': { name: 'Henrik Solberg' },
            'Contributor:3': { name: 'Prefacer Ignored' },
            'Work:kca-work-1': {
              stats: {
                averageRating: 4.42,
                ratingsCount: 12345,
                textReviewsCount: 987,
              },
              details: {
                publicationTime: firstPublishedMs,
                awardsWon: [
                  {
                    name: 'Solstice Prize',
                    category: 'Best Novel',
                    awardedAt: awardMs,
                    designation: 'AWARD',
                  },
                  {
                    name: 'Meridian Honor',
                    category: null,
                    awardedAt: null,
                    designation: 'NOMINEE',
                  },
                ],
              },
            },
          },
        },
      },
    };

    const html = `
      <!doctype html>
      <html>
        <head>
          <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
        </head>
        <body>
          <script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>
        </body>
      </html>
    `;

    expect(parseCatalogBookPage(html, '777001')).toEqual({
      bookId: '777001',
      title: 'Starlight Foundry (Orbital Guild, #2)',
      authors: ['Nadia Okafor', 'Henrik Solberg'],
      description: 'A forgotten smelter awakens.\n\nTwo archivists trace its signal.',
      averageRating: 4.42,
      ratingsCount: 12345,
      reviewsCount: 987,
      pages: 384,
      publishedYear: 2019,
      firstPublishedYear: 1962,
      publisher: 'Northstar Press',
      language: 'English',
      format: 'Hardcover',
      isbn13: '9780000000102',
      genres: ['Science Fiction', 'Mystery'],
      series: ['Orbital Guild #2', 'Deep Catalog'],
      awards: ['Solstice Prize Best Novel (1963)', 'Meridian Honor (nominee)'],
      url: 'https://www.goodreads.com/book/show/777001',
    });
  });

  it('decodes HTML entities and normalizes whitespace in JSON-LD authors, title and awards', () => {
    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Book',
      name: 'Wrinkles &amp; Rivers',
      bookFormat: 'Hardcover',
      numberOfPages: 240,
      inLanguage: 'English',
      isbn: '9780000000404',
      awards: 'Reader&apos;s Choice (2020)',
      author: [
        { '@type': 'Person', name: 'Madeleine L&apos;Engle' },
        { '@type': 'Person', name: 'Charlotte  Gordon' },
      ],
    };

    const html = `<html><head><script type="application/ld+json">${JSON.stringify(jsonLd)}</script></head></html>`;

    expect(parseCatalogBookPage(html, '777004')).toMatchObject({
      title: 'Wrinkles & Rivers',
      authors: ["Madeleine L'Engle", 'Charlotte Gordon'],
      awards: ["Reader's Choice (2020)"],
    });
  });

  it('rejects non-Book JSON-LD schemas and mismatched Apollo legacyId records', () => {
    const websiteHtml = `
      <html>
        <head>
          <script type="application/ld+json">${JSON.stringify({ '@type': 'WebSite', name: 'Goodreads' })}</script>
        </head>
      </html>
    `;
    expect(() => parseCatalogBookPage(websiteHtml, '111')).toThrow(UnexpectedPageError);

    const mismatchedApollo = {
      props: {
        pageProps: {
          apolloState: {
            'Book:other': {
              legacyId: '222',
              title: 'Wrong Book',
              description: 'Belongs to another book',
            },
          },
        },
      },
    };
    const mismatchedHtml = `<html><body><script id="__NEXT_DATA__">${JSON.stringify(mismatchedApollo)}</script></body></html>`;
    expect(() => parseCatalogBookPage(mismatchedHtml, '111')).toThrow(UnexpectedPageError);
  });

  it('falls back to apolloState contributors when JSON-LD is missing', () => {
    const nextData = {
      props: {
        pageProps: {
          apolloState: {
            'Book:only': {
              legacyId: '777002',
              title: 'Paper Bridges',
              primaryContributorEdge: { node: { __ref: 'Contributor:10' } },
              secondaryContributorEdges: [
                { node: { __ref: 'Contributor:10' } },
                { node: { __ref: 'Contributor:11' } },
              ],
              details: {
                numPages: 210,
                isbn: '9780000000202',
              },
            },
            'Contributor:10': { name: 'Tessa Moura' },
            'Contributor:11': { name: 'Davi Prado' },
          },
        },
      },
    };

    const html = `
      <html>
        <body>
          <script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>
        </body>
      </html>
    `;

    const book = parseCatalogBookPage(html, '777002');
    expect(book.title).toBe('Paper Bridges');
    expect(book.authors).toEqual(['Tessa Moura', 'Davi Prado']);
    expect(book.pages).toBe(210);
    expect(book.isbn13).toBe('9780000000202');
    expect(book.description).toBeNull();
  });

  it('falls back to JSON-LD when __NEXT_DATA__ is missing or contains invalid JSON', () => {
    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Book',
      name: 'Lanterns of Salt',
      bookFormat: 'Ebook',
      numberOfPages: 256,
      inLanguage: 'Portuguese',
      isbn: '9780000000303',
      awards: 'Aurora Prize (2021), Harbor Medal (2022), Aurora Prize (2021)',
      author: { '@type': 'Person', name: 'Livia Mendes' },
      aggregateRating: {
        ratingValue: '4.18',
        ratingCount: 310,
        reviewCount: 42,
      },
    };

    const htmlWithBrokenNextData = `
      <html>
        <head>
          <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
        </head>
        <body>
          <script id="__NEXT_DATA__" type="application/json">{ not valid json</script>
        </body>
      </html>
    `;

    expect(parseCatalogBookPage(htmlWithBrokenNextData, '777003')).toEqual({
      bookId: '777003',
      title: 'Lanterns of Salt',
      authors: ['Livia Mendes'],
      description: null,
      averageRating: 4.18,
      ratingsCount: 310,
      reviewsCount: 42,
      pages: 256,
      publishedYear: null,
      firstPublishedYear: null,
      publisher: null,
      language: 'Portuguese',
      format: 'Ebook',
      isbn13: '9780000000303',
      genres: [],
      series: [],
      awards: ['Aurora Prize (2021)', 'Harbor Medal (2022)'],
      url: 'https://www.goodreads.com/book/show/777003',
    });
  });

  it('throws UnexpectedPageError when neither __NEXT_DATA__ nor JSON-LD provides a title', () => {
    const html = '<html><body><h1>Empty Page</h1></body></html>';
    expect(() => parseCatalogBookPage(html, '777999')).toThrow(UnexpectedPageError);
  });
});
