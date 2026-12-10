import { Tools, Constants, normalizeServerName, splitMCPToolKey } from 'librechat-data-provider';
import type {
  AgentInputs,
  LCTool,
  LCToolRegistry,
  SubagentExecutionContext,
} from '@librechat/agents';
import type { SubagentToolInheritance } from 'librechat-data-provider';
import { requiresCodeWorkspaceCapabilities } from './tools';

type ToolSurface = Pick<AgentInputs, 'toolDefinitions' | 'toolRegistry' | 'tools'>;

/** Project only tools that survived the parent's normal capability and permission checks. */
export function selectInheritedSubagentTools(
  parent: ToolSurface,
  policy: SubagentToolInheritance,
): Map<string, LCTool> {
  const native = new Set(policy.tools);
  const servers = new Set(policy.mcpServers);
  const result = new Map<string, LCTool>();
  const definitions = [...(parent.toolRegistry?.values() ?? []), ...(parent.toolDefinitions ?? [])];
  for (const definition of definitions) {
    const isMcp =
      definition.toolType === 'mcp' ||
      definition.serverName != null ||
      definition.name.includes(Constants.mcp_delimiter);
    if (isMcp ? servers.has(definition.serverName ?? '') : native.has(definition.name)) {
      result.set(definition.name, definition);
    }
  }
  for (const tool of parent.tools ?? []) {
    if (
      'name' in tool &&
      typeof tool.name === 'string' &&
      !tool.name.includes(Constants.mcp_delimiter) &&
      native.has(tool.name) &&
      !result.has(tool.name)
    ) {
      result.set(tool.name, { name: tool.name });
    }
  }
  return result;
}

function matchesInheritedTool(definition: LCTool, inherited: ReadonlyMap<string, LCTool>): boolean {
  const allowed = inherited.get(definition.name);
  return allowed != null && allowed.serverName === definition.serverName;
}

export function restrictSubagentToolRegistry(
  registry: LCToolRegistry | undefined,
  inherited: ReadonlyMap<string, LCTool>,
): LCToolRegistry | undefined {
  return registry == null
    ? undefined
    : new Map(
        [...registry].filter(
          ([name, definition]) =>
            inherited.has(name) && matchesInheritedTool(definition, inherited),
        ),
      );
}

export function restrictSubagentTools(
  input: AgentInputs,
  inherited: ReadonlyMap<string, LCTool>,
): AgentInputs {
  return {
    ...input,
    toolDefinitions: input.toolDefinitions?.filter((tool) => matchesInheritedTool(tool, inherited)),
    toolRegistry: restrictSubagentToolRegistry(input.toolRegistry, inherited),
    tools: input.tools?.filter((tool) => 'name' in tool && inherited.has(tool.name)),
  };
}

/** Select parent configuration keys needed to initialize the projected tools on a saved child. */
export function selectInheritedAgentToolKeys(
  parentKeys: readonly string[],
  inherited: ReadonlyMap<string, LCTool>,
): string[] {
  const servers = new Set(
    [...inherited.values()].flatMap(({ serverName }) =>
      serverName ? [serverName, normalizeServerName(serverName)] : [],
    ),
  );
  const code = requiresCodeWorkspaceCapabilities([...inherited.keys()]);
  const serverNames = [...servers];
  return parentKeys.filter((name) => {
    if (inherited.has(name) || (code && name === Tools.execute_code)) {
      return true;
    }
    const [tool, server] = splitMCPToolKey(name, serverNames);
    return (
      server != null &&
      servers.has(server) &&
      (tool === Constants.mcp_all ||
        inherited.has(`${tool}${Constants.mcp_delimiter}${normalizeServerName(server)}`))
    );
  });
}

export type SubagentToolScope = {
  parentId: string;
  tools: ReadonlyMap<string, LCTool>;
};

/** The SDK stamps this lineage. Request payload and tool arguments cannot opt into inheritance. */
export function getInheritedSubagentToolScope(
  scope: SubagentToolScope | undefined,
  context: SubagentExecutionContext | undefined,
): SubagentToolScope | undefined {
  return scope != null && context?.ancestry[0]?.parentAgentId === scope.parentId
    ? scope
    : undefined;
}
