// Path of Exile 2 rules of the skill gem tools (lua/poe2/skills.lua reports
// the gem fields they read: familyIds, isLineage, maxLevel, statSet).
//
// PoB-PoE2 facts: a support's family is its granted effect's `gemFamily` ids;
// in one socket group a later support of a family replaces an earlier one
// whatever their tiers (CalcSetup's addBestSupport, which marks the earlier
// one superseded). Support gems have one level. Lineage supports may be
// socketed once each across the build (a warning in PoB). No support socket
// limit is modelled by PoB; the game gives a skill gem up to 5 support sockets.

import type { GemDataInfo, SkillGemInstance, SkillGroupInfo } from './build-session.js';

/** Most support gems a skill gem takes in Path of Exile 2 (plus the skill gem itself: 6 slots). */
export const POE2_MAX_LINK_SLOTS = 6;

/** The gem fields the family rules read. */
export interface FamilyGem {
  familyIds?: string[];
}

/** True when the two gems share a support family. */
export function sharesFamily(a: FamilyGem, b: FamilyGem): boolean {
  const ids = new Set(a.familyIds ?? []);
  return (b.familyIds ?? []).some((id) => ids.has(id));
}

/** The enabled supports of `group` sharing a family with `gem`, except gem `except` (1-based). */
export function familyMates(group: SkillGroupInfo, gem: FamilyGem, except?: number): SkillGemInstance[] {
  return group.gems.filter((g) => g.isSupport && g.enabled && g.index !== except && sharesFamily(g, gem));
}

export interface GemRef {
  index: number;
  name: string;
}

export interface SupersedeReport {
  /** Supports of the same family before the new gem: it replaces them (they stop applying). */
  supersedes?: GemRef[];
  /** Supports of the same family after it: they replace the new gem (it does nothing). */
  supersededBy?: GemRef[];
  note?: string;
}

/** What putting support `gem` at index `index` of `group` does to same-family supports (PoB-PoE2's later-replaces-earlier rule). */
export function supersedeReport(group: SkillGroupInfo, index: number, gem: GemDataInfo): SupersedeReport {
  if (!gem.isSupport) return {};
  const mates = familyMates(group, gem, index);
  if (mates.length === 0) return {};
  const ref = (g: SkillGemInstance): GemRef => ({ index: g.index, name: g.name });
  const earlier = mates.filter((g) => g.index < index).map(ref);
  const later = mates.filter((g) => g.index > index).map(ref);
  const parts: string[] = [];
  if (earlier.length > 0) {
    parts.push(`${gem.name} supersedes ${earlier.map((g) => `${g.name} (gem ${g.index})`).join(', ')}: same support family, and Path of Building applies only the later one in a group`);
  }
  if (later.length > 0) {
    parts.push(`${later.map((g) => `${g.name} (gem ${g.index})`).join(', ')} supersede${later.length === 1 ? 's' : ''} ${gem.name}: same support family, and Path of Building applies only the later one in a group, so ${gem.name} does nothing there`);
  }
  return {
    ...(earlier.length > 0 ? { supersedes: earlier } : {}),
    ...(later.length > 0 ? { supersededBy: later } : {}),
    note: parts.join('. '),
  };
}

/** evaluate_gem_levels' default levels on PoE2: current -1 to +4 within the gem's levels; a support has one. */
export function poe2DefaultLevels(current: number, gem: GemDataInfo): { levels: number[]; note?: string } {
  const max = gem.maxLevel ?? gem.naturalMaxLevel ?? current;
  if (gem.isSupport && max <= 1) {
    return { levels: [1], note: `${gem.name} is a Path of Exile 2 support gem: it has one level, so there is nothing to scale` };
  }
  const levels: number[] = [];
  for (let lv = Math.max(1, current - 1); lv <= Math.min(current + 4, max); lv++) levels.push(lv);
  return { levels };
}
