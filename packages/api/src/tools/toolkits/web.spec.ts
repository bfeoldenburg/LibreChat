import { buildWebSearchContext, buildWebSearchDynamicContext } from './web';

jest.mock('librechat-data-provider', () => ({
  Tools: { web_search: 'web_search' },
  replaceSpecialVars: jest.fn(({ now }: { now?: string }) => now ?? 'NOW'),
}));

describe('web search context', () => {
  it('keeps static context free of volatile date replacements', () => {
    const context = buildWebSearchContext();

    expect(context).toContain('web_search');
    expect(context).not.toContain('NOW');
    expect(context).not.toContain('{{iso_datetime}}');
  });

  it('guides the model to answer directly when a search is not warranted', () => {
    const context = buildWebSearchContext();

    expect(context).toContain('when requested or when facts are current or uncertain');
    expect(context).toContain('Otherwise answer directly');
  });

  it('keeps literal citation escapes and punctuation guidance in the system prompt', () => {
    const context = buildWebSearchContext();

    expect(context).toContain('after punctuation');
    expect(context).toContain('Statement.\\ue202turn0search0');
    expect(context).toContain('\\ue200\\ue202turn0search0\\ue202turn0news1\\ue201');
    expect(context).toContain('\\ue203Cited text.\\ue204\\ue202turn0search0');
  });

  it('builds dynamic context from the supplied conversation anchor', () => {
    const context = buildWebSearchDynamicContext('2024-01-02T03:04:05.000Z');
    const secondContext = buildWebSearchDynamicContext('2024-01-02T03:04:05.000Z');

    expect(context).toBe(
      '# `web_search` Runtime Context\nConversation Date & Time: 2024-01-02T03:04:05.000Z',
    );
    expect(secondContext).toBe(context);
  });
});
