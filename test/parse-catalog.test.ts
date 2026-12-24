import { describe, expect, it } from 'vitest';
import { UnexpectedPageError } from '../src/goodreads/errors.js';
import {
  MAXIMUM_REVIEW_LENGTH,
  parseCatalogBookPage,
  parseCatalogBookPageWithReviews,
  parseCatalogSearchResults,
} from '../src/goodreads/parse-catalog.js';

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

describe('parseCatalogBookPageWithReviews', () => {
  const buildPageWithApollo = (apolloState: Record<string, unknown>): string => {
    const nextData = { props: { pageProps: { apolloState } } };
    return `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
  };

  it('extracts community reviews with rating fallback, spoiler detection, sanitization, truncation and no author PII', () => {
    const createdAtMs = Date.UTC(2026, 2, 10, 14, 30, 0);
    const emojiFiller = `${'a'.repeat(MAXIMUM_REVIEW_LENGTH - 1)}🎉trailing text`;

    const html = buildPageWithApollo({
      ROOT_QUERY: {
        'getBookByLegacyId({"legacyId":"888001"})': { __ref: 'Book:kca-888001' },
        'getReviews({"filters":{"resourceId":"kca://work/other"}})': {
          totalCount: 99,
          edges: [{ node: { __ref: 'Review:wrong-work' } }],
        },
        'getReviews({"filters":{"resourceId":"kca://work/888"}})': {
          totalCount: 250,
          edges: [
            { node: { __ref: 'Review:1' } },
            { node: { __ref: 'Review:2' } },
            { node: { __ref: 'Review:3' } },
            { node: { __ref: 'Review:4' } },
            { node: { __ref: 'Review:5' } },
            { node: { __ref: 'Review:malformed-empty' } },
            null,
          ],
        },
      },
      'Book:kca-888001': {
        legacyId: '888001',
        title: 'Harbor of Echoes',
        work: { __ref: 'Work:kca://work/888' },
      },
      'Work:kca://work/888': {
        id: 'kca://work/888',
      },
      'User:author-1': {
        name: 'Real Person Name Should Never Leak',
        webUrl: 'https://www.goodreads.com/user/show/12345',
        isAuthor: true,
      },
      'User:reader-2': {
        name: 'Another Person Name',
        webUrl: 'https://www.goodreads.com/user/show/67890',
        isAuthor: false,
      },
      'Review:wrong-work': {
        rating: 1,
        text: 'Belongs to another work',
      },
      'Review:1': {
        preciseRating: 4.5,
        rating: 4,
        text: 'Great\u200b story!\u202e\u{e0001}<br/><br/><br/>See https://evil.example.test/steal and www.example.org/promo',
        spoilerStatus: false,
        likeCount: 42,
        commentCount: 7,
        createdAt: createdAtMs,
        creator: { __ref: 'User:author-1' },
      },
      'Review:2': {
        rating: 0,
        text: 'Plot twist: <input class="spoiler__control" type="checkbox"/><label class="spoiler">hidden reveal</label>',
        spoilerStatus: false,
        likeCount: 3,
        commentCount: 0,
        createdAt: null,
        creator: { __ref: 'User:reader-2' },
      },
      'Review:3': {
        rating: 5,
        text: 'Marked via flag.',
        spoilerStatus: true,
        likeCount: 11,
        commentCount: 1,
      },
      'Review:4': {
        rating: 3,
        text: emojiFiller,
        spoilerStatus: false,
      },
      'Review:5': {
        rating: 4,
        text: '<span class="spoilerContainer">Secret ending</span>',
        spoilerStatus: false,
      },
      'Review:malformed-empty': {
        rating: 5,
        text: '   \u200b   ',
      },
    });

    const page = parseCatalogBookPageWithReviews(html, '888001');

    expect(page.book.title).toBe('Harbor of Echoes');
    expect(page.reviewSample).not.toBeNull();
    expect(page.reviewSample?.totalReviewsCount).toBe(250);
    expect(page.reviewSample?.reviews).toHaveLength(5);

    const [first, second, third, fourth, fifth] = page.reviewSample?.reviews ?? [];
    expect(first).toEqual({
      rating: 4.5,
      text: 'Great story!\n\nSee [link removed] and [link removed]',
      isTruncated: false,
      hasSpoilers: false,
      likeCount: 42,
      commentCount: 7,
      createdAt: new Date(createdAtMs).toISOString(),
      isGoodreadsAuthor: true,
    });
    expect(JSON.stringify(page.reviewSample)).not.toContain('Real Person Name');
    expect(JSON.stringify(page.reviewSample)).not.toContain('goodreads.com/user/show');

    expect(second).toMatchObject({
      rating: null,
      hasSpoilers: true,
      likeCount: 3,
      commentCount: 0,
      createdAt: null,
      isGoodreadsAuthor: false,
    });
    expect(third?.hasSpoilers).toBe(true);
    expect(fifth?.hasSpoilers).toBe(true);

    // Emoji at the 1500th code point must not be split into a broken surrogate pair.
    expect(fourth?.isTruncated).toBe(true);
    expect(fourth?.text.endsWith('🎉…')).toBe(true);
    expect(Array.from(fourth?.text ?? '').length).toBe(MAXIMUM_REVIEW_LENGTH + 1);
  });

  it('truncates long reviews on a word boundary after 80% of the maximum length', () => {
    const words = `${'word '.repeat(280)}${'longtail '.repeat(40)}`;
    const html = buildPageWithApollo({
      ROOT_QUERY: {
        getReviews: {
          totalCount: 1,
          edges: [{ node: { __ref: 'Review:long' } }],
        },
      },
      'Book:long': { legacyId: '888002', title: 'Long Review Book' },
      'Review:long': { rating: 4, text: words },
    });

    const page = parseCatalogBookPageWithReviews(html, '888002');
    const review = page.reviewSample?.reviews[0];

    expect(review?.isTruncated).toBe(true);
    expect(review?.text.endsWith('longtail…')).toBe(true);
    expect(Array.from(review?.text ?? '').length).toBeLessThanOrEqual(MAXIMUM_REVIEW_LENGTH + 1);
  });

  it('returns reviewSample as null when the page only provides JSON-LD', () => {
    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Book',
      name: 'JSON-LD Only Book',
    };
    const html = `<html><head><script type="application/ld+json">${JSON.stringify(jsonLd)}</script></head></html>`;

    const page = parseCatalogBookPageWithReviews(html, '888003');
    expect(page.book.title).toBe('JSON-LD Only Book');
    expect(page.reviewSample).toBeNull();
  });

  it('strips additional invisible characters before URL redaction and keeps flag emojis intact on truncation', () => {
    const flagFiller = `${'a'.repeat(MAXIMUM_REVIEW_LENGTH - 1)}🇧🇷trailing`;
    const html = buildPageWithApollo({
      ROOT_QUERY: {
        getReviews: {
          totalCount: 2,
          edges: [{ node: { __ref: 'Review:hidden-url' } }, { node: { __ref: 'Review:flag' } }],
        },
      },
      'Book:sanitize': { legacyId: '888004', title: 'Sanitized Book' },
      'Review:hidden-url': {
        rating: 4,
        text: 'Check ht\u00adtps://evil.test/x \u061c\u180e\u{e0100}clean',
      },
      'Review:flag': {
        rating: 5,
        text: flagFiller,
      },
    });

    const page = parseCatalogBookPageWithReviews(html, '888004');
    const [hiddenUrlReview, flagReview] = page.reviewSample?.reviews ?? [];

    expect(hiddenUrlReview?.text).toBe('Check [link removed] clean');
    expect(flagReview?.isTruncated).toBe(true);
    expect(flagReview?.text.endsWith('🇧🇷…')).toBe(true);
  });

  it('does not match another work whose identifier only shares a prefix', () => {
    const html = buildPageWithApollo({
      ROOT_QUERY: {
        'getBookByLegacyId({"legacyId":"888005"})': { __ref: 'Book:kca-888005' },
        'getReviews({"filters":{"resourceId":"kca://work/8881"}})': {
          totalCount: 50,
          edges: [{ node: { __ref: 'Review:other' } }],
        },
      },
      'Book:kca-888005': {
        legacyId: '888005',
        title: 'Target Book',
        work: { __ref: 'Work:kca://work/888' },
      },
      'Work:kca://work/888': {
        id: 'kca://work/888',
      },
      'Review:other': {
        rating: 1,
        text: 'Belongs to work 8881',
      },
    });

    const page = parseCatalogBookPageWithReviews(html, '888005');
    expect(page.book.title).toBe('Target Book');
    expect(page.reviewSample).toBeNull();
  });
});
