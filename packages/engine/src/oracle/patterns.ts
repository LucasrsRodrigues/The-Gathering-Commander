// Sentence patterns of the Oracle reader (épico 11). Each pattern recognizes one exact shape of an ability line and
// returns its piece of the effect model. Lines no pattern recognizes stay manual: on doubt, never guess.
//
// The list starts empty (T11.2); each wave adds patterns measured by the coverage command (T11.3). Only the reader
// (deriveRules.ts) uses this file: the rules core never sees Oracle text.

import { parseManaCost } from '../deriveRules'
import { KEYWORDS, type Ability, type AbilityCost, type ActivatedAbility, type CardType, type Change, type Filter, type Keyword, type ManaAbility, type StaticAbility } from '../types'
import { countValue, nounFilter, parseSpellLine } from './sentences'

export interface LineContext {
  types: CardType[] // of the card being read
}

// What a recognized line adds to the card's rules.
export interface Recognized {
  spell?: Ability
  etb?: Ability
  activated?: ActivatedAbility
  mana?: ManaAbility
  statics?: StaticAbility // épico 12
  enchant?: Filter // épico 12: an Aura's "Enchant <x>"
}

export interface LinePattern {
  id: string
  match(line: string, ctx: LineContext): Recognized | null
}

// Wave 1: whole lines of instants and sorceries made of known sentences (oracle/sentences.ts).
const SPELL_LINE: LinePattern = {
  id: 'spell-line',
  match(line, ctx) {
    if (!ctx.types.includes('instant') && !ctx.types.includes('sorcery')) return null
    const spell = parseSpellLine(line)
    return spell ? { spell } : null
  },
}

// Wave 1: "When this creature enters, <known sentences>." on permanents (CR 603.6a). "you may", "if" (intervening if)
// and "or another…" are other shapes and stay manual.
const ENTERS = /^When this (?:card|creature|land|artifact|enchantment|permanent|Vehicle) enters, (?!you may |if )(.+)$/
const SELF_DEALS = /^(?:it|this (?:creature|land|artifact|enchantment|permanent)) deals /i
// The effect part of a permanent's ability: "it deals" / "this creature deals" are the permanent's own damage.
function permanentEffect(text: string): Ability | null {
  const rest = text.replace(SELF_DEALS, 'this card deals ')
  return parseSpellLine(rest.startsWith('this card ') ? rest : rest[0]!.toUpperCase() + rest.slice(1))
}

const ETB_LINE: LinePattern = {
  id: 'etb-line',
  match(line, ctx) {
    if (ctx.types.includes('instant') || ctx.types.includes('sorcery')) return null
    const m = ENTERS.exec(line)
    const parsed = m && permanentEffect(m[1]!)
    return parsed ? { etb: { ...parsed, text: line } } : null
  },
}

// Wave 2: "<cost>: <known sentences>." on permanents (CR 602.1), with "Activate only as a sorcery." at the end.
// Every cost item must be known; loyalty ("+1:"), graveyard costs ("Exile this card from your graveyard") and
// limits ("Activate only once each turn.") stay manual. Mana abilities ("{T}: Add {G}.") are read elsewhere.
const SELF_NOUN = '(?:card|creature|artifact|enchantment|land|permanent)'
function parseCost(text: string): AbilityCost | null {
  const cost: AbilityCost = {}
  for (const item of text.split(', ')) {
    if (item === '{T}' && !cost.tap) cost.tap = true
    else if (/^(\{[^}]+\})+$/.test(item) && !cost.mana && !item.includes('{T}') && !item.includes('{Q}')) {
      const mana = parseManaCost(item)
      if (!mana || mana.unknown || mana.x) return null
      cost.mana = mana
    } else if (new RegExp(`^Sacrifice this ${SELF_NOUN}$`).test(item) && !cost.sacrifice) cost.sacrifice = 'self'
    else if (/^Sacrifice an? /.test(item) && !cost.sacrifice) {
      const filter = nounFilter(item.replace(/^Sacrifice an? /, ''))
      if (!filter) return null
      cost.sacrifice = filter
    } else if (item === 'Discard a card' && !cost.discard) cost.discard = 1
    else if (/^Pay \d{1,2} life$/.test(item) && !cost.life) cost.life = Number(item.split(' ')[1])
    else return null
  }
  return Object.keys(cost).length ? cost : null
}

const ACTIVATED_LINE: LinePattern = {
  id: 'activated-line',
  match(line, ctx) {
    if (ctx.types.includes('instant') || ctx.types.includes('sorcery')) return null
    const m = /^([^:"]+): (.+)$/.exec(line)
    if (!m) return null
    const cost = parseCost(m[1]!)
    if (!cost) return null
    const sorcery = m[2]!.endsWith(' Activate only as a sorcery.')
    const parsed = permanentEffect(sorcery ? m[2]!.slice(0, -' Activate only as a sorcery.'.length) : m[2]!)
    return parsed ? { activated: { ...parsed, text: line, cost, ...(sorcery ? { sorcerySpeed: true } : {}) } } : null
  },
}

// Épico 12: "Equip {N}" and "Equip legendary creature {N}" (CR 702.6): attach to target creature you control, only
// as a sorcery.
const EQUIP_LINE: LinePattern = {
  id: 'equip-line',
  match(line) {
    const m = /^Equip( legendary creature)? ((?:\{[^}]+\})+)$/.exec(line)
    const mana = m && parseManaCost(m[2]!)
    if (!m || !mana || mana.unknown || mana.x) return null
    const filter: Filter = { types: ['creature'], controller: 'you', ...(m[1] ? { supertypes: ['legendary'] } : {}) }
    return { activated: { text: line, cost: { mana }, sorcerySpeed: true, targets: [{ kind: 'object', filter, count: 1 }], effects: [{ kind: 'attach', to: 'target' }] } }
  },
}

// "Enchant creature", "Enchant land", "Enchant creature you control"… (CR 303.4a), on Auras.
const ENCHANT_LINE: LinePattern = {
  id: 'enchant-line',
  match(line) {
    const m = /^Enchant (.+)$/.exec(line)
    const filter = m && nounFilter(m[1]!)
    return filter ? { enchant: filter } : null
  },
}

// "haste", "hexproof and haste", "flying, vigilance, and lifelink" → keywords the engine knows; null otherwise.
function keywordList(text: string): Keyword[] | null {
  const words = text.replace(/, and /g, ', ').replace(/ and /g, ', ').split(', ')
  const out: Keyword[] = []
  for (const w of words) {
    const k = KEYWORDS.find((x) => x.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`) === w)
    if (!k) return null
    out.push(k)
  }
  return out.length ? out : null
}
const signedValue = (s: string) => ({ kind: 'fixed' as const, n: Number(s) })

// "Equipped creature gets +2/+2 [and has trample].", "Enchanted creature has flying." (layers 6 and 7c).
const ATTACHED_STATIC: LinePattern = {
  id: 'attached-static',
  match(line) {
    const m = /^(Equipped|Enchanted) creature (?:gets ([+-]\d{1,2})\/([+-]\d{1,2})(?: for each (.+?))?(?: and has (.+?))?|has (.+?))\.$/.exec(line)
    if (!m) return null
    const changes: Change[] = []
    if (m[2]) {
      // "+1/+1 for each land you control": the count where the 1 was (T11.11's counts).
      const count = m[4] ? countValue(m[4]) : null
      if (m[4] && (!count || Math.abs(Number(m[2])) > 1 || Math.abs(Number(m[3])) > 1)) return null
      const each = (n: string) => (count && Number(n) === 1 ? count : count && Number(n) === 0 ? signedValue('0') : signedValue(n))
      if (count && (Number(m[2]) < 0 || Number(m[3]) < 0)) return null
      changes.push({ kind: 'modifyPT', power: each(m[2]), toughness: each(m[3]!) })
    }
    const kws = m[5] ?? m[6]
    if (kws) {
      const keywords = keywordList(kws)
      if (!keywords) return null
      changes.push({ kind: 'addKeywords', keywords })
    }
    return { statics: { affects: { kind: 'attached' }, changes, text: line } }
  },
}

export const PATTERNS: LinePattern[] = [SPELL_LINE, ETB_LINE, ACTIVATED_LINE, EQUIP_LINE, ENCHANT_LINE, ATTACHED_STATIC]

export function recognize(line: string, ctx: LineContext, patterns: readonly LinePattern[] = PATTERNS): Recognized | null {
  for (const p of patterns) {
    const hit = p.match(line, ctx)
    if (hit) return hit
  }
  return null
}
