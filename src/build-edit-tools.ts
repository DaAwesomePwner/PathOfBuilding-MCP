// Committed build edits beyond items, config and the passive tree:
// apply_changes (keep an evaluate_changes variant as one undoable step), the
// socket group edits create_socket_group, delete_socket_group and
// set_main_skill, the build's fundamentals set_character_level and
// set_ascendancy, set_weapon_set and set_flask_active. Each pushes one undo entry and records one command for
// crash replay (BuildSession).

import { z } from 'zod';
import { weaponSetSchema, type WeaponSet } from './poe2-tree.js';
import type {
  ApplyChangesResult,
  AscendancyChangeResult,
  ClassChoice,
  FlaskActiveResult,
  LevelChangeResult,
  SkillEditResult,
  StatDiffResult,
  TreeEditNode,
} from './build-session.js';
import { type EvaluateChangesVariant, gemLevel, gemQuality, MAX_LABEL, MAX_VARIANT_GEMS, statSetArg, variantSchema } from './evaluate-changes.js';
import type { ToolRegistrar } from './tool-registry.js';
import type { Game } from './game.js';

/** server.ts's swap_item result shape (`diff` by category, `keyDeltas`). */
type SummarizeStatDiff = (result: StatDiffResult, game?: Game) => unknown;

/** The slots a socket group can be socketed in (PoB's "Socketed in" list). */
const GROUP_SLOTS = [
  'Weapon 1', 'Weapon 2', 'Weapon 1 Swap', 'Weapon 2 Swap', 'Weapon 1 Set 3', 'Weapon 2 Set 3', 'Helmet', 'Body Armour', 'Gloves', 'Boots',
  'Amulet', 'Ring 1', 'Ring 2', 'Ring 3', 'Belt',
] as const;

const UNDO = 'Call undo_last_change to revert this change (one step).';

function node(n: TreeEditNode): Record<string, unknown> {
  return {
    id: n.id,
    name: n.name,
    type: n.type,
    ...(n.ascendancyName ? { ascendancyName: n.ascendancyName } : {}),
    // PoE2: the weapon set and an attribute node's choice.
    ...(n.weaponSet !== undefined ? { weaponSet: n.weaponSet } : {}),
    ...(n.attribute !== undefined ? { attribute: n.attribute } : {}),
    ...(n.choice !== undefined ? { choice: n.choice } : {}),
  };
}

function points(nodes: TreeEditNode[], cost: 'passive' | 'ascendancy'): number {
  return nodes.filter((n) => n.pointCost === cost).length;
}

function applyResponse(result: ApplyChangesResult, label: string | undefined, summarize: SummarizeStatDiff): unknown {
  const s = result.summary;
  if (result.unchanged) {
    return {
      status: 'unchanged',
      ...(label !== undefined ? { label } : {}),
      masteries: result.masteries ?? [],
      message: result.attributesUnchanged
        ? 'Every node already has that attribute or option (and every flask slot that state); nothing was changed or pushed to undo.'
        : result.flasksUnchanged
          ? 'Every mastery already has that effect and every flask slot is already in that state; nothing was changed or pushed to undo.'
          : 'Every mastery already has that effect; nothing was changed or pushed to undo.',
    };
  }
  return {
    status: 'applied',
    ...(label !== undefined ? { label } : {}),
    ...(result.added.length > 0 ? { added: result.added.map(node) } : {}),
    ...(result.removed.length > 0 ? { removed: result.removed.map(node) } : {}),
    ...(result.masteries && result.masteries.length > 0 ? { masteries: result.masteries } : {}),
    ...(result.weaponSetChanged ? { weaponSetChanged: result.weaponSetChanged } : {}),
    ...(result.attributeChanged ? { attributeChanged: result.attributeChanged } : {}),
    ...(result.mainSkill !== undefined ? { mainSkill: result.mainSkill } : {}),
    ...(s
      ? {
          pointsUsed: points(result.added, 'passive'),
          pointsRefunded: points(result.removed, 'passive'),
          ascendancyPointsUsed: points(result.added, 'ascendancy'),
          ascendancyPointsRefunded: points(result.removed, 'ascendancy'),
          points: {
            used: s.totalPoints,
            max: s.maxNormalPoints,
            remaining: s.maxNormalPoints - s.totalPoints,
            ascendancyUsed: s.ascendancyPoints,
            ascendancyMax: s.maxAscendancyPoints,
            ...(s.weaponSets ? { weaponSets: s.weaponSets } : {}),
          },
        }
      : {}),
    ...(summarize(result) as object),
    undo: UNDO,
  };
}

function classChoice(c: ClassChoice): Record<string, unknown> {
  return { className: c.className, ascendancy: c.ascendancy, secondaryAscendancy: c.secondaryAscendancy };
}

function levelResponse(result: LevelChangeResult, summarize: SummarizeStatDiff): unknown {
  const previous = { previousLevel: result.previous.level, ...(result.previous.autoMode ? { previousLevelMode: 'auto' } : {}) };
  if (result.unchanged) {
    return { status: 'unchanged', level: result.level, ...previous, message: 'The level is already this (manual mode); nothing was changed or pushed to undo.' };
  }
  return { status: 'set', level: result.level, ...previous, ...(summarize(result) as object), undo: UNDO };
}

function flaskResponse(result: FlaskActiveResult, summarize: SummarizeStatDiff): unknown {
  const fields = { slot: result.slot, active: result.active, item: result.item, ...(result.itemType ? { itemType: result.itemType } : {}) };
  if (result.unchanged) {
    return { status: 'unchanged', ...fields, message: `${result.slot} is already ${result.active ? 'active' : 'inactive'}; nothing was changed or pushed to undo.` };
  }
  return { status: result.active ? 'activated' : 'deactivated', ...fields, ...(summarize(result) as object), undo: UNDO };
}

function ascendancyResponse(result: AscendancyChangeResult, summarize: SummarizeStatDiff): unknown {
  if (result.unchanged) {
    return { status: 'unchanged', ...classChoice(result.to), message: 'The build already has that class and ascendancy; nothing was changed or pushed to undo.' };
  }
  const s = result.summary;
  return {
    status: 'changed',
    from: classChoice(result.from),
    to: classChoice(result.to),
    ...(result.removed.length > 0 ? { removed: result.removed.map(node) } : {}),
    pointsRefunded: points(result.removed, 'passive'),
    ascendancyPointsRefunded: points(result.removed, 'ascendancy'),
    points: {
      used: s.totalPoints,
      max: s.maxNormalPoints,
      remaining: s.maxNormalPoints - s.totalPoints,
      ascendancyUsed: s.ascendancyPoints,
      ascendancyMax: s.maxAscendancyPoints,
    },
    ...(summarize(result) as object),
    undo: UNDO,
  };
}

function skillEditResponse(status: string, fields: Record<string, unknown>, result: SkillEditResult, summarize: SummarizeStatDiff): unknown {
  // PoE2: Path of Building's skill warnings (lineage supports over their limit, skill slots).
  const warnings = Array.isArray(result.details.warnings) ? { warnings: result.details.warnings } : {};
  if (result.unchanged) return { status: 'unchanged', ...fields, mainSkill: result.mainSkill, ...warnings };
  return { status, ...fields, mainSkill: result.mainSkill, ...warnings, ...(summarize(result) as object), undo: UNDO };
}

export function registerBuildEditTools(tools: ToolRegistrar, summarize: SummarizeStatDiff): void {
  tools.engine<{ variant: EvaluateChangesVariant }>(
    'apply_changes',
    {
      description:
        'Make one variant part of the build, in exactly the format evaluate_changes takes, as one step. Changes the build; undo_last_change reverts it. ' +
        'Try it with evaluate_changes first: the stats come out the same. The whole variant is checked before anything changes, so a refused one changes nothing. ' +
        'Returns nodes added and removed, points and the stat change. Pass on `note` (PoE2: for example charms that no longer count) and `ignoredMods` (item lines Path of Building does not count).',
      inputSchema: {
        variant: variantSchema,
      },
    },
    async ({ variant }, session) => {
      const { label, ...rest } = variant;
      return applyResponse(await session.applyChanges(rest), label, (r) => summarize(r, session.game));
    },
  );

  tools.engine<{
    gems: Array<{ name: string; level?: number; quality?: number; enabled?: boolean; statSet?: number | string }>;
    slot?: (typeof GROUP_SLOTS)[number];
    label?: string;
    enabled?: boolean;
    setAsMain?: boolean;
  }>(
    'create_socket_group',
    {
      description:
        'Add a skill with its supports as a new socket group, and return its index and the stat change. Changes the build; undo_last_change reverts it. ' +
        'DPS stays that of the main skill unless `setAsMain` (in a build without skills the first group is the main one). Change its gems later with apply_changes. PoE2: pass on `warnings`.',
      inputSchema: {
        gems: z
          .array(
            z.object({
              name: z.string().min(1),
              level: gemLevel.optional(),
              quality: gemQuality.optional(),
              enabled: z.boolean().optional(),
              statSet: statSetArg.optional().describe('[PoE2 only] Index or label (lookup_gem `statSets`).'),
            }),
          )
          .min(1)
          .max(MAX_VARIANT_GEMS)
          .describe('Active skill and supports by name. Default level: PoE1 20, PoE2 the highest natural level (supports have one); default quality 0.'),
        slot: z.enum(GROUP_SLOTS).optional().describe('Default none. The "Set 3" slots need a PoE2 build with a third weapon set.'),
        label: z.string().max(MAX_LABEL).optional(),
        enabled: z.boolean().optional().describe('Default true.'),
        setAsMain: z.boolean().optional().describe('Default false.'),
      },
    },
    async (args, session) => {
      const result = await session.createSocketGroup(args);
      const group = result.details.group as { index?: number; gems?: unknown } | undefined;
      return skillEditResponse('created', { group: result.details.index, gems: group?.gems ?? [] }, result, (r) => summarize(r, session.game));
    },
  );

  tools.engine<{ group: number }>(
    'delete_socket_group',
    {
      description:
        'Delete a socket group and return the stat change. Changes the build; undo_last_change reverts it. ' +
        'Every later group moves up one index, so read list_skill_groups again. Deleting the main group makes the one that takes its place the main skill.',
      inputSchema: {
        group: z.number().int().positive().describe('1-based, from list_skill_groups.'),
      },
    },
    async ({ group }, session) => {
      const result = await session.deleteSocketGroup(group);
      return skillEditResponse('deleted', { deleted: result.details.deleted, mainGroup: result.details.mainSocketGroup }, result, (r) => summarize(r, session.game));
    },
  );

  tools.engine<{ group: number; activeSkill?: number; statSet?: number | string }>(
    'set_main_skill',
    {
      description:
        'Choose the skill the DPS numbers are for: a socket group and, when it has several active skills, which one. Returns the stat change. Changes the build; undo_last_change reverts it. ' +
        "To see another skill's DPS only once, use evaluate_changes `mainSkill`.",
      inputSchema: {
        group: z.number().int().positive().describe('1-based, from list_skill_groups.'),
        activeSkill: z.number().int().positive().optional().describe('1-based within the group (default: the current one).'),
        statSet: statSetArg.optional().describe('[PoE2 only] Index or label, e.g. "Beam" (list_skill_groups `statSets`).'),
      },
    },
    async ({ group, activeSkill, statSet }, session) => {
      const result = await session.setMainSkill(group, activeSkill, statSet);
      return skillEditResponse(
        'set',
        {
          mainGroup: result.details.mainSocketGroup,
          activeSkill: result.details.activeSkill,
          ...(result.details.statSet !== undefined ? { statSet: result.details.statSet } : {}),
        },
        result,
        (r) => summarize(r, session.game),
      );
    },
  );

  tools.engine<{ level: number }>(
    'set_character_level',
    {
      description:
        'Set the character level and return the stat change (life, accuracy, the enemy level and so on follow it). Changes the build; undo_last_change reverts it.',
      inputSchema: {
        level: z.number().int().min(1).max(100),
      },
    },
    async ({ level }, session) => levelResponse(await session.setCharacterLevel(level), (r) => summarize(r, session.game)),
  );

  tools.engine<{ weaponSet: WeaponSet }>(
    'set_weapon_set',
    {
      description:
        'Choose the weapon set the build uses and return the stat change. Changes the build; undo_last_change reverts it. ' +
        'PoE2: the main skill can still use the other set; `effectiveWeaponSet` is the one that counts.',
      inputSchema: { weaponSet: weaponSetSchema.describe('3 only on PoE2, when unlocked.') },
    },
    async ({ weaponSet }, session) => {
      const result = await session.setWeaponSet(weaponSet);
      const { selectedWeaponSet, effectiveWeaponSet, unchanged } = result;
      return {
        selectedWeaponSet, effectiveWeaponSet, unchanged,
        ...(summarize(result, session.game) as object),
        ...(!unchanged ? { undo: UNDO } : {}),
      };
    },
  );

  tools.engine<{ slot: string; active: boolean }>(
    'set_flask_active',
    {
      description:
        'Turn a flask slot (PoE2: also a charm slot) on or off, as the "Activate this flask" box in Path of Building, and return the stat change. A flask, tincture or charm counts only while its slot is on. Changes the build; undo_last_change reverts it. ' +
        'To try it first use evaluate_changes `flasks`. The `flasks` buff of toggle_buffs is something else: the "while using a flask" condition. ' +
        'PoE2: only as many active charms count as the build has charm slots; `note` says when some are left out.',
      inputSchema: {
        slot: z.string().min(1).describe('E.g. "Flask 1", PoE2 also "Charm 1".'),
        active: z.boolean(),
      },
    },
    async ({ slot, active }, session) => flaskResponse(await session.setFlaskActive(slot, active), (r) => summarize(r, session.game)),
  );

  tools.engine<{ ascendancy?: string; secondaryAscendancy?: string; className?: string; allowTreeReset?: boolean }>(
    'set_ascendancy',
    {
      description:
        "Change the ascendancy, bloodline or class, and return the passives lost, the points and the stat change. A new ascendancy or bloodline removes the passives of the old one. Changes the build; undo_last_change reverts it.",
      inputSchema: {
        ascendancy: z.string().min(1).max(60).optional().describe('E.g. "Elementalist", or "None".'),
        secondaryAscendancy: z.string().min(1).max(60).optional().describe('[PoE1 only] Bloodline, e.g. "Aul Bloodline", or "None".'),
        className: z.string().min(1).max(30).optional().describe('E.g. "Witch"; also needed for an ascendancy of another class.'),
        allowTreeReset: z.boolean().optional().describe('Accept that a class change removes passives which do not connect to the new start (default false: refused).'),
      },
    },
    async (args, session) => ascendancyResponse(await session.setAscendancy(args), (r) => summarize(r, session.game)),
  );
}
