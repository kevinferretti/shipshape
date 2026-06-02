export type CursorPage<TItem> = {
  data: TItem[];
  next_cursor: string | null;
};

export type CursorPageOptions = {
  cursor?: string;
};

export async function* paginateCursor<TItem, TOptions extends CursorPageOptions>(
  options: TOptions,
  fetchPage: (options: TOptions) => Promise<CursorPage<TItem>>,
): AsyncGenerator<TItem, void, unknown> {
  let cursor = options.cursor;

  do {
    const pageOptions = { ...options, ...(cursor === undefined ? {} : { cursor }) };
    const page = await fetchPage(pageOptions);

    for (const item of page.data) {
      yield item;
    }

    cursor = page.next_cursor ?? undefined;
  } while (cursor !== undefined);
}
