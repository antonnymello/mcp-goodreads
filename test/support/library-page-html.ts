type PageContent = {
  reviewIds: string[];
  totalBooks: number | null;
  shelfName?: string;
  omittedField?: string;
};

const cell = (field: string, content = ''): string =>
  `<td class="field ${field}"><div class="value">${content}</div></td>`;

const row = (reviewId: string, omittedField?: string): string => {
  const cells = {
    title: `<a href="/book/show/${reviewId}-invented">Invented ${reviewId}</a>`,
    author: '<a href="/author/show/1">Tester, Invented</a>',
    shelves: '<a class="shelfLink" href="/review/list/1?shelf=read">read</a>',
    rating: '<div class="stars" data-rating="4.0"></div>',
    review: '',
    num_pages: '',
    date_read: '',
    date_added: '',
  };
  const html = Object.entries(cells)
    .filter(([field]) => field !== omittedField)
    .map(([field, content]) => cell(field, content));
  return `<tr id="review_${reviewId}" class="bookalike review">${html.join('')}</tr>`;
};

export const libraryPageHtml = ({
  reviewIds,
  totalBooks,
  shelfName,
  omittedField,
}: PageContent): string => {
  const title = totalBooks === null ? 'Books' : `Tester’s books (${totalBooks} books)`;
  const shelfList =
    shelfName === undefined
      ? ''
      : `<div id="paginatedShelfList"><div class="userShelf"><a href="/review/list/1?shelf=${shelfName}">${shelfName} (1)</a></div></div>`;
  return `<title>${title}</title>${shelfList}<table id="books"><tbody>${reviewIds.map((reviewId) => row(reviewId, omittedField)).join('')}</tbody></table>`;
};
