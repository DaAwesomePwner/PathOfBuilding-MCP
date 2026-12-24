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
  .describe('Attribute node: "str", "dex" or "int". Choice node (an ascendancy notable or campaign reward with options): the option\'s name, stat text only it has, or its 1-based position.');

/** `weaponSet` on the tools that allocate nodes. */
export const weaponSetArg = weaponSetSchema.describe(
  '[PoE2 only] Allocate in set 1, set 2 or an unlocked set 3. Passives use that set\'s points and count only while the set is in use. ' +
    'Paths run through the main tree and that weapon set only; keystones, jewel sockets, campaign rewards and ascendancy nodes are refused there (Path of Building allocates them on the main tree only), except the ascendancy nodes that exist per weapon set (Weapon Masteries), which need it. Omitted: the main tree.',
);

/** `attribute` on the tools that allocate nodes. */
export const attributeArg = attributeSchema.describe(
  '[PoE2 only] The attribute ("str", "dex" or "int") every "+5 to any Attribute" node the allocation adds gets, path nodes included. Omitted: Path of Building\'s default, Strength.',
);

/** `attributes` on the tools that allocate nodes; `switchAllocated` for probe / apply_changes variants. */
export function attributesArg(switchAllocated: boolean) {
  return z
    .array(z.object({ node: z.number().int().describe('Attribute node or choice node id.'), attribute: nodeOptionSchema }))
    .max(MAX_ATTRIBUTE_CHOICES)
    .describe(
      '[PoE2 only] Per node: [{node, attribute}] for attribute nodes (overrides `attribute` for them) and choice nodes (the option; omitted: the first) on the allocated paths' +
        (switchAllocated ? ', or allocated ones to switch.' : '; switch allocated ones with set_attribute_nodes.'),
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
        'Switch allocated "+5 to any Attribute" passive nodes to Strength, Dexterity or Intelligence, or allocated choice nodes (ascendancy notables and campaign rewards with options) to another option, as Path of Building\'s choice on the tree does, and return each node with its attribute and the one it had (`previous`) plus the before/after stat diff. Nodes that exist only with the option switched away from are removed with it (`removed`). ' +
        'PERMANENTLY mutates the build as one undo step (undo_last_change reverts it; export_build includes it). Nodes that already have their attribute alone are reported `unchanged` (nothing pushed to undo). ' +
        'The whole request is checked first and refused with an error (nothing changes) if a node is unknown, not an attribute or choice node (or lacks that option; the error lists them), not allocated (allocate it with allocate_nodes `attribute` / `attributes`) or listed twice. ' +
        'get_passive_tree lists each allocated attribute node with its `attribute` and each choice node with its `choice`; evaluate_changes `attributes` tries a switch without committing it.',
      inputSchema: {
        nodes: z
          .array(z.object({ node: z.number().int().describe('Allocated attribute node or choice node id.'), attribute: nodeOptionSchema }))
          .min(1)
          .max(MAX_ATTRIBUTE_CHOICES)
          .describe('The nodes and the attribute or option each gets.'),
      },
    },
    async ({ nodes }, session) => attributeNodesResponse(await session.setAttributeNodes(nodes), (r) => summarize(r, session.game)),
  );
}
