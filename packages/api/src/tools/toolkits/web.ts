import { Tools, replaceSpecialVars } from 'librechat-data-provider';

/** Builds the web search tool context with citation format instructions. */
export function buildWebSearchContext(): string {
  return `# \`${Tools.web_search}\`:
Search immediately when requested or when facts are current or uncertain. Otherwise answer directly. Use the conversation date/time for recency. Lead with a brief answer, then organize relevant details in Markdown.

Cite every non-obvious fact or quote after punctuation. Copy result anchors verbatim: \\ue202turn{N}{type}{index}, where type is search, news, image, or ref. Use \\ue200…\\ue201 for groups and \\ue203…\\ue204 for highlights.
Examples:
- Statement.\\ue202turn0search0
- Statement. \\ue200\\ue202turn0search0\\ue202turn0news1\\ue201
- \\ue203Cited text.\\ue204\\ue202turn0search0
Use literal escape sequences. Never substitute symbols, links, numbered references, footnotes, or HTML tags for anchors.`;
}

/** Builds dynamic web search context scoped to the logical turn start time. */
export function buildWebSearchDynamicContext(now?: string | number | Date): string {
  return `# \`${Tools.web_search}\` Runtime Context
Conversation Date & Time: ${replaceSpecialVars({ text: '{{iso_datetime}}', now })}`.trim();
}
