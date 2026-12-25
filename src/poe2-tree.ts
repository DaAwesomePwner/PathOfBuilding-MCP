// Path of Exile 2 passive-tree arguments shared by the tree tools (weapon-set
// passives, attribute node and choice node options; lua/poe2/tree.lua implements them and the
// bridge refuses them on PoE1), and the PoE2-only tool set_attribute_nodes.

import { z } from 'zod';
import type { AttributeNodesResult, StatDiffResult } from './build-session.js';
import type { ToolRegistrar } from './tool-registry.js';
import type { Game } from './game.js';

/** Most attribute choices in one call (the bridge's limit). */
export const MAX_ATTRIBUTE_CHOICES = 100;

export const weaponSetSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export type WeaponSet = z.infer<typeof weaponSetSchema>;

export const attributeSchema = z.enum(['str', 'dex', 'int']);

/** What `attributes` / set_attribute_nodes choose on a node (the bridge checks it against the node). */
const nodeOptionSchema = z
  .union([z.string().min(1).max(300), z.number().int()])
  .describe('"str", "dex" or "int"; for a node with options the option\'s name, stat text or 1-based position.');

/** `weaponSet` on the tools that allocate nodes. */
export const weaponSetArg = weaponSetSchema.describe(
  '[PoE2 only] Allocate in this weapon set (3 only when unlocked): the nodes count only while it is in use. ' +
    'Default: the main tree, required for keystones, jewel sockets and ascendancy nodes (but Weapon Masteries need a set).',
);

/** `attribute` on the tools that allocate nodes. */
export const attributeArg = attributeSchema.describe('[PoE2 only] For every "+5 to any Attribute" node this allocates, path included (default "str").');

/** `attributes` on the tools that allocate nodes; `switchAllocated` for probe / apply_changes variants. */
export function attributesArg(switchAllocated: boolean) {
  return z
    .array(z.object({ node: z.number().int(), attribute: nodeOptionSchema }))
    .max(MAX_ATTRIBUTE_CHOICES)
    .describe(
      '[PoE2 only] By node id: the attribute, or the option of a node that offers several (default: the first). ' +
        (switchAllocated ? 'Allocated nodes are switched.' : 'Switch allocated nodes with set_attribute_nodes.'),
    );
}


type SummarizeStatDiff = (result: StatDiffResult, game?: Game) => unknown;

function attributeNodesResponse(result: AttributeNodesResult, summarize: SummarizeStatDiff): unknown {
  if (result.unchanged) {
    return { status: 'unchanged', nodes: result.nodes, message: 'Every node already has that attribute or option; nothing was changed or pushed to undo.' };
  }
  return { status: 'changed', nodes: result.nodes, ...(result.removed ? { removed: result.removed } : {}), ...(summarize(result) as object), undo: 'Call undo_last_change to revert this change.' };
}

export function registerPoE2TreeTools(tools: ToolRegistrar, summarize: SummarizeStatDiff): void {
  tools.engine<{ nodes: Array<{ node: number; attribute: string | number }> }>(
    'set_attribute_nodes',
    {
      description:
        'Switch allocated "+5 to any Attribute" nodes to Strength, Dexterity or Intelligence, or allocated nodes with options (some ascendancy notables, campaign rewards) to another option. Returns the previous choices and the stat change. ' +
        'Changes the build; undo_last_change reverts it. get_passive_tree shows the current choices; evaluate_changes `attributes` tries a switch without keeping it.',
      inputSchema: {
        nodes: z
          .array(z.object({ node: z.number().int().describe('Id from get_passive_tree.'), attribute: nodeOptionSchema }))
          .min(1)
          .max(MAX_ATTRIBUTE_CHOICES),
      },
    },
    async ({ nodes }, session) => attributeNodesResponse(await session.setAttributeNodes(nodes), (r) => summarize(r, session.game)),
  );
}
