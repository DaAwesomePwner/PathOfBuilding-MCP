/**
 * The `calcs` block of a main skill (lua/calcs-summary.lua) and the difference
 * of two of them, as compare_builds reports it. Pure.
 */

/** A type's damage in one channel: base x (1 + incPct / 100) x the other factors = result. Factors that are 1 are left out. */
export interface CalcsDamageEntry {
  result: number;
  base?: number;
  incPct?: number;
  moreMult?: number;
  /** Damage over time only: 1 + the damage over time multiplier. */
  dotMulti?: number;
  auraMult?: number;
  /** PoE1: the part of the type not converted to others. */
  conversionMult?: number;
  /** Double and triple damage, warcries and the like. */
  hitMult?: number;
  /** Lucky rolls, modifiers of only the minimum or maximum. */
  rollMult?: number;
  /** Path of Building's rounding of the minimum and maximum to whole numbers. */
  roundingMult?: number;
  effMult?: number;
  /** Types this damage was partly converted or gained from. */
  convertedFrom?: string[];
  /** Why the factors are left out. */
  note?: string;
}

export type CalcsDamageTypes = Record<string, CalcsDamageEntry>;

export interface CalcsEnemyRow {
  resist?: number;
  penetration?: number;
  effectiveResist?: number;
  takenIncPct?: number;
  takenMoreMult?: number;
  effMult?: number;
}

/** PoE2: one Affinity bonus on the equipment. */
export interface CalcsAffinity {
  tag: string;
  count: number;
  threshold: number;
  active: boolean;
  slots?: string[];
  mod: string;
  modType: string;
  value?: number | boolean;
  item?: string;
}

export interface CalcsNames {
  names: string[];
  more?: number;
}

export interface SkillCalcs {
  note?: string;
  skill?: {
    id: string;
    name: string;
    part?: string;
    group?: number;
    activeSkill?: number;
    statSet?: { index: number; label?: string };
    weaponSet?: number;
  };
  level?: {
    baseLevel?: number;
    effectiveLevel: number;
    uncappedLevel?: number;
    maxLevel?: number;
    atLevelCap: boolean;
    excessLevels?: number;
  };
  damage?: {
    hit?: {
      speed?: number;
      critChance?: number;
      critMultiplier?: number;
      hitChance?: number;
      averageDamage?: number;
      dps?: number;
      /** PoE2: `dps` = averageDamage x speed x these two; left out when 1. */
      dpsMultiplier?: number;
      quantityMultiplier?: number;
      /** PoE2 projectile skills: the count, whether `dps` grows with it, and what `dps` leaves out (`note`). */
      projectileCount?: number;
      projectilesCountedInDps?: boolean;
      note?: string;
      types: CalcsDamageTypes;
      offHandTypes?: CalcsDamageTypes;
    };
    dot?: { instanceDps?: number; dps?: number; types: CalcsDamageTypes };
    ailments?: Record<string, { dps: number; effMult?: number }>;
  };
  /** `hit` belongs to the hit channel's `types`, `offHandHit` to its `offHandTypes`. */
  enemy?: { curses: string[]; hit?: Record<string, CalcsEnemyRow>; offHandHit?: Record<string, CalcsEnemyRow>; dot?: Record<string, CalcsEnemyRow> };
  buffs?: CalcsNames;
  debuffs?: CalcsNames;
  affinities?: CalcsAffinity[];
}

/** Characters of JSON the difference may take. */
export const MAX_CALCS_CHARS = 6_000;
const MAX_TEXT = 80;
/** Rows per one-sided list, tried in this order until the block fits. */
const LIST_CAPS = [30, 12, 6, 3, 0];

const clip = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text);

/** The lists of a block are lists, whichever way an empty Lua table was sent. */
export function normalizeCalcs(raw: SkillCalcs): SkillCalcs {
  const arr = <T>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : []);
  const names = (v: CalcsNames): CalcsNames => ({ ...v, names: arr(v.names) });
  return {
    ...raw,
    ...(raw.enemy ? { enemy: { ...raw.enemy, curses: arr(raw.enemy.curses) } } : {}),
    ...(raw.buffs ? { buffs: names(raw.buffs) } : {}),
    ...(raw.debuffs ? { debuffs: names(raw.debuffs) } : {}),
    ...(raw.affinities ? { affinities: arr(raw.affinities) } : {}),
  };
}

type Row = Record<string, unknown>;

/** What a field that is left out stands for, on a row that is there. */
const DEFAULTS: Record<string, number> = {
  conversionMult: 1, hitMult: 1, rollMult: 1, auraMult: 1, takenMoreMult: 1, penetration: 0, hitChance: 100,
  dpsMultiplier: 1, quantityMultiplier: 1,
};
/** Never a difference: why factors are left out, and rounding. */
const NOT_COMPARED = ['note', 'roundingMult'];

/** The fields of two rows that differ, as { a, b }; null when none does. `skip`: fields compared elsewhere. */
function diffRow(a: Row, b: Row, skip: readonly string[] = []): Row | null {
  const out: Row = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (skip.includes(key) || NOT_COMPARED.includes(key)) continue;
    // An entry without factors (`note`) says nothing about the ones it leaves out; a channel's note is about its DPS.
    const value = (row: Row): unknown => {
      if (row[key] !== undefined) return row[key];
      if (key === 'effectiveResist') return row.resist ?? null;
      return (row.note === undefined || 'types' in row) && key in DEFAULTS ? DEFAULTS[key] : null;
    };
    const [va, vb] = [value(a), value(b)];
    if (JSON.stringify(va) === JSON.stringify(vb)) continue;
    out[key] = { a: va, b: vb };
  }
  if (Object.keys(out).length === 0) return null;
  const note = 'types' in a && a.note !== b.note ? { a: a.note ?? null, b: b.note ?? null } : (a.note ?? b.note);
  return note !== undefined ? { ...out, note } : out;
}

/** Rows by type: fields that differ per type; a type on one side only whole, the other side null. */
function diffRows(a: Record<string, object> = {}, b: Record<string, object> = {}): Row | null {
  const out: Row = {};
  for (const type of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const row = a[type] && b[type] ? diffRow(a[type] as Row, b[type] as Row) : { a: a[type] ?? null, b: b[type] ?? null };
    if (row) out[type] = row;
  }
  return Object.keys(out).length ? out : null;
}

/** `row` without its null and undefined fields; null when nothing is left. */
function present(row: Row): Row | null {
  const kept = Object.entries(row).filter(([, v]) => v !== null && v !== undefined);
  return kept.length ? Object.fromEntries(kept) : null;
}

const TYPE_FIELDS = ['types', 'offHandTypes'] as const;

function diffDamage(a: SkillCalcs['damage'] = {}, b: SkillCalcs['damage'] = {}): Row | null {
  const channel = (key: 'hit' | 'dot'): Row | null => {
    const [ca, cb] = [a[key] as Row | undefined, b[key] as Row | undefined];
    if (!ca && !cb) return null;
    if (!ca || !cb) return { a: ca ?? null, b: cb ?? null };
    const types = Object.fromEntries(TYPE_FIELDS.map((f) => [f, diffRows(ca[f] as CalcsDamageTypes, cb[f] as CalcsDamageTypes)]));
    return present({ ...diffRow(ca, cb, TYPE_FIELDS), ...types });
  };
  return present({ hit: channel('hit'), dot: channel('dot'), ailments: diffRows(a.ailments, b.ailments) });
}

function oneSided<T>(onlyA: T[], onlyB: T[], cap: number): Row | null {
  const side = (list: T[]): T[] | null => (list.length && cap ? list.slice(0, cap) : null);
  const more = Math.max(0, onlyA.length - cap) + Math.max(0, onlyB.length - cap);
  return present({ onlyA: side(onlyA), onlyB: side(onlyB), more: more || null });
}

/** The names one side alone has. A cut list does not tell which names after its last one it has. */
function diffNames(a: CalcsNames | undefined, b: CalcsNames | undefined, cap: number): Row | null {
  const only = (x: CalcsNames | undefined, y: CalcsNames | undefined): string[] => {
    const last = y?.more ? y.names[y.names.length - 1] : undefined;
    return (x?.names ?? []).filter((n) => !y?.names.includes(n) && (last === undefined || n < last)).map(clip);
  };
  return oneSided(only(a, b), only(b, a), cap);
}

/** Affinity bonuses one side alone has, and those both have with another item count. The item they are on does not matter. */
function diffAffinities(a: CalcsAffinity[] = [], b: CalcsAffinity[] = [], cap: number): Row | null {
  const compact = ({ tag, count, threshold, active, mod, modType, value }: CalcsAffinity): Row => ({
    tag, count, threshold, active, mod: clip(mod), modType, ...(value !== undefined ? { value } : {}),
  });
  const key = (x: CalcsAffinity): string => JSON.stringify([x.tag, x.threshold, x.mod, x.modType, x.value]);
  const freeB = [...b];
  const onlyA: Row[] = [];
  const changed: Row[] = [];
  for (const row of a) {
    const at = freeB.findIndex((x) => key(x) === key(row));
    if (at < 0) {
      onlyA.push(compact(row));
      continue;
    }
    const [other] = freeB.splice(at, 1);
    if (other.count === row.count) continue;
    changed.push({
      ...compact(row),
      count: { a: row.count, b: other.count },
      active: row.active === other.active ? row.active : { a: row.active, b: other.active },
    });
  }
  const sides = oneSided(onlyA, freeB.map(compact), cap);
  if (!changed.length) return sides;
  const more = Number(sides?.more ?? 0) + Math.max(0, changed.length - cap);
  return present({ changed: cap ? changed.slice(0, cap) : null, ...sides, more: more || null });
}

/** A side's skill, level and note; with `damage` its channels too. */
function side(calcs: SkillCalcs, damage: boolean): Row {
  const { skill, level, note } = calcs;
  return {
    ...(skill
      ? {
          skill: {
            ...skill,
            name: clip(skill.name),
            ...(skill.part !== undefined ? { part: clip(skill.part) } : {}),
            ...(skill.statSet ? { statSet: { ...skill.statSet, ...(skill.statSet.label !== undefined ? { label: clip(skill.statSet.label) } : {}) } } : {}),
          },
        }
      : {}),
    ...(level ? { level } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(damage && calcs.damage ? { damage: calcs.damage } : {}),
  };
}

/**
 * Why the main skills' damage differs: both sides' skill and level, and the
 * values that differ as { a, b } (a channel or type only one side has: whole,
 * the other side null). With different main skills, each side's `damage`
 * instead. At most MAX_CALCS_CHARS: long one-sided lists are cut (`more`),
 * then whole parts are left out (`omitted`).
 */
export function diffCalcs(a: SkillCalcs, b: SkillCalcs): Row {
  const sameSkill = a.skill?.id === b.skill?.id;
  const block = (cap: number, omitted: string[]): Row => {
    const damage = sameSkill ? diffDamage(a.damage, b.damage) : null;
    const enemy = sameSkill ? { hit: diffRows(a.enemy?.hit, b.enemy?.hit), offHandHit: diffRows(a.enemy?.offHandHit, b.enemy?.offHandHit), dot: diffRows(a.enemy?.dot, b.enemy?.dot) } : {};
    const parts: Row = {
      damage,
      enemy: present(enemy),
      curses: diffNames({ names: a.enemy?.curses ?? [] }, { names: b.enemy?.curses ?? [] }, cap),
      buffs: diffNames(a.buffs, b.buffs, cap),
      debuffs: diffNames(a.debuffs, b.debuffs, cap),
      affinities: diffAffinities(a.affinities, b.affinities, cap),
    };
    const left = omitted.filter((part) => parts[part] !== null || (part === 'damage' && !sameSkill));
    for (const part of omitted) delete parts[part];
    const full = !sameSkill && !omitted.includes('damage');
    return {
      ...(sameSkill ? {} : { note: 'the main skills differ: each side has its own `damage`, not a difference' }),
      a: side(a, full),
      b: side(b, full),
      ...present(parts),
      ...(left.length ? { omitted: left } : {}),
    };
  };
  const attempts: Array<[number, string[]]> = [
    ...LIST_CAPS.map((cap): [number, string[]] => [cap, []]),
    [0, ['enemy']],
    [0, ['enemy', 'damage']],
  ];
  let out: Row = {};
  for (const [cap, omitted] of attempts) {
    out = block(cap, omitted);
    if (JSON.stringify(out).length <= MAX_CALCS_CHARS) break;
  }
  return out;
}
