import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createGame, deriveCardRules, legalTargets, replay, type Action, type CardRef, type GameEvent, type GameState, type OracleFacts, type Ruleset } from '../src'
import { charsOf } from '../src/layers'
import { act, expectError, keepAll } from './helpers'

const ALL: OracleFacts[] = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'equip.json'), 'utf8'))
const facts = (name: string) => ALL.find((f) => f.name === name)!
const card = (name: string): CardRef => ({ name, typeLine: facts(name).typeLine, rules: deriveCardRules(facts(name)) })

describe('Equipment and Auras: reading the real Oracle (épico 12, T12.4)', () => {
  it('Equip, Enchant and "equipped/enchanted creature gets/has" are automated', () => {
    for (const name of ['Swiftfoot Boots', 'Lightning Greaves', 'Bonesplitter', 'Loxodon Warhammer', 'Holy Strength', 'Unholy Strength', 'Shuko', 'Blackblade Reforged', 'Ethereal Armor']) {
      expect(card(name).rules!.coverage, name).toBe('automated')
    }
    expect(card('Swiftfoot Boots').rules).toMatchObject({
      statics: [{ affects: { kind: 'attached' }, changes: [{ kind: 'addKeywords', keywords: ['hexproof', 'haste'] }] }],
      activated: [{ text: 'Equip {1}', sorcerySpeed: true, cost: { mana: { generic: 1 } }, targets: [{ kind: 'object', filter: { types: ['creature'], controller: 'you' } }], effects: [{ kind: 'attach' }] }],
    })
    expect(card('Blackblade Reforged').rules!.activated!.map((a) => a.targets![0]!)).toEqual([
      { kind: 'object', filter: { types: ['creature'], controller: 'you', supertypes: ['legendary'] }, count: 1 },
      { kind: 'object', filter: { types: ['creature'], controller: 'you' }, count: 1 },
    ])
    expect(card('Holy Strength').rules!.enchant).toEqual({ types: ['creature'] })
  })

  it('what they do beyond that stays manual (partial)', () => {
    for (const name of ['Rancor', 'Pacifism', 'Whispersilk Cloak', "Konda's Banner", 'Utopia Sprawl']) expect(card(name).rules!.coverage, name).toBe('partial')
    expect(card('Utopia Sprawl').rules!.enchant).toEqual({ subtypes: ['Forest'] })
  })
})

const BEAR: CardRef = { name: 'Test Bear', typeLine: 'Creature — Bear', rules: deriveCardRules({ name: 'Test Bear', typeLine: 'Creature — Bear', manaCost: '{1}{G}', oracleText: '', keywords: [], colorIdentity: ['G'], power: '2', toughness: '2' }) }
const FOREST: CardRef = { name: 'Forest', typeLine: 'Basic Land — Forest', rules: deriveCardRules({ name: 'Forest', typeLine: 'Basic Land — Forest', manaCost: '', oracleText: '', keywords: [], colorIdentity: ['G'] }) }
const CARDS = ['Swiftfoot Boots', 'Lightning Greaves', 'Holy Strength', 'Blackblade Reforged']
function game(): GameState {
  const deck = { commanders: [BEAR], cards: [...CARDS.map(card), ...Array(3).fill(FOREST), ...Array(60).fill(BEAR)] }
  return keepAll(createGame({ seed: 4, startingPlayer: 'p1', ruleset: { timingRules: 'off', manaRules: 'off', combatRules: 'block' }, players: [{ id: 'p1', name: 'Ana', deck }, { id: 'p2', name: 'Bia', deck }] }))
}
type Run = { state: GameState; events: GameEvent[]; actions: Action[] }
const run = (s: GameState): Run => ({ state: s, events: [], actions: [] })
function step(r: Run, action: Action): Run {
  const out = act(r.state, action)
  return { state: out.state, events: [...r.events, ...out.events], actions: [...r.actions, action] }
}
function put(r: Run, owner: string, name: string, to: 'hand' | 'battlefield'): [Run, string] {
  const id = Object.values(r.state.objects).find((o) => o.owner === owner && o.card.name === name && o.zone !== to && o.zone !== 'battlefield')!.id
  return [step(r, { type: 'moveObject', player: owner, objectId: id, to }), id]
}
function resolveTo(r: Run, depth: number): Run {
  let out = r
  for (let i = 0; i < 12 && out.state.stack.length > depth && out.state.priority && !out.state.pending; i++) out = step(out, { type: 'passPriority', player: out.state.priority.player })
  return out
}
const chars = (r: Run, id: string) => charsOf(r.state, r.state.objects[id]!)
const equip = (r: Run, equipment: string, creature: string): Run => resolveTo(step(r, { type: 'activateAbility', player: 'p1', objectId: equipment, index: 0, targets: [{ object: creature }] }), 0)
const withRules = (r: Run, rules: Partial<Ruleset>): Run => ({ ...r, state: { ...r.state, ruleset: { ...r.state.ruleset, ...rules } } })

describe('Equipment and Auras in play', () => {
  it('Swiftfoot Boots: the equipped creature has hexproof and haste; equipping another moves both', () => {
    let [r, boots] = put(run(game()), 'p1', 'Swiftfoot Boots', 'battlefield')
    let a: string, b: string
    ;[r, a] = put(r, 'p1', 'Test Bear', 'battlefield')
    ;[r, b] = put(r, 'p1', 'Test Bear', 'battlefield')
    r = equip(r, boots, a)
    expect(r.state.objects[boots]!.attachedTo).toBe(a)
    expect(chars(r, a).keywords).toEqual(['haste', 'hexproof'])
    // Hexproof: the opponent cannot target it; its controller can.
    expect(legalTargets(r.state, { kind: 'any' }, { controller: 'p2' })).not.toContainEqual({ object: a })
    expect(legalTargets(r.state, { kind: 'any' }, { controller: 'p1' })).toContainEqual({ object: a })
    r = equip(r, boots, b)
    expect([chars(r, a).keywords, chars(r, b).keywords]).toEqual([[], ['haste', 'hexproof']])
  })

  it('Lightning Greaves: shroud — no one can target it, not even its controller', () => {
    let [r, greaves] = put(run(game()), 'p1', 'Lightning Greaves', 'battlefield')
    let a: string
    ;[r, a] = put(r, 'p1', 'Test Bear', 'battlefield')
    r = equip(r, greaves, a)
    expect(legalTargets(r.state, { kind: 'any' }, { controller: 'p1' })).not.toContainEqual({ object: a })
  })

  it('the Equipment stays when the creature leaves, unattached (CR 704.5n)', () => {
    let [r, boots] = put(run(game()), 'p1', 'Swiftfoot Boots', 'battlefield')
    let a: string
    ;[r, a] = put(r, 'p1', 'Test Bear', 'battlefield')
    r = equip(r, boots, a)
    r = step(r, { type: 'moveObject', player: 'p1', objectId: a, to: 'graveyard' })
    expect(r.state.objects[boots]).toMatchObject({ zone: 'battlefield' })
    expect(r.state.objects[boots]!.attachedTo).toBeUndefined()
    expect(r.events).toContainEqual({ type: 'attached', objectId: boots, to: null })
  })

  it('equip only as a sorcery, with the rules on', () => {
    let [r, boots] = put(run(game()), 'p1', 'Swiftfoot Boots', 'battlefield')
    let a: string
    ;[r, a] = put(r, 'p1', 'Test Bear', 'battlefield')
    const on = withRules(r, { timingRules: 'block' })
    const upkeep = { ...on.state, turn: { ...on.state.turn, step: 'upkeep' as const } }
    expectError(upkeep, { type: 'activateAbility', player: 'p1', objectId: boots, index: 0, targets: [{ object: a }] }, 'ruleBlocked')
  })

  it('Holy Strength: cast with a target, it enters attached; it goes to the graveyard when the creature leaves (704.5m)', () => {
    let [r, aura] = put(run(game()), 'p1', 'Holy Strength', 'hand')
    let a: string
    ;[r, a] = put(r, 'p1', 'Test Bear', 'battlefield')
    r = resolveTo(step(r, { type: 'castSpell', player: 'p1', objectId: aura, targets: [{ object: a }] }), 0)
    expect(r.state.objects[aura]).toMatchObject({ zone: 'battlefield', attachedTo: a })
    expect([chars(r, a).power, chars(r, a).toughness]).toEqual([3, 4])
    r = step(r, { type: 'moveObject', player: 'p1', objectId: a, to: 'hand' })
    expect(r.state.objects[aura]!.zone).toBe('graveyard')
  })

  it('an Aura whose target left before it resolved does not resolve (CR 608.3b)', () => {
    let [r, aura] = put(run(game()), 'p1', 'Holy Strength', 'hand')
    let a: string
    ;[r, a] = put(r, 'p1', 'Test Bear', 'battlefield')
    r = step(r, { type: 'castSpell', player: 'p1', objectId: aura, targets: [{ object: a }] })
    r = step(r, { type: 'moveObject', player: 'p1', objectId: a, to: 'hand' })
    r = resolveTo(r, 0)
    expect(r.state.objects[aura]!.zone).toBe('graveyard')
    expect(r.events.some((e) => e.type === 'stackItemFizzled')).toBe(true)
  })

  it('Blackblade Reforged counts lands; only a legendary creature for {3}', () => {
    let [r, blade] = put(run(game()), 'p1', 'Blackblade Reforged', 'battlefield')
    let a: string
    ;[r, a] = put(r, 'p1', 'Test Bear', 'battlefield')
    for (let i = 0; i < 3; i++) [r] = put(r, 'p1', 'Forest', 'battlefield')
    expectError(r.state, { type: 'activateAbility', player: 'p1', objectId: blade, index: 0, targets: [{ object: a }] }, 'invalidTarget') // not legendary
    r = resolveTo(step(r, { type: 'activateAbility', player: 'p1', objectId: blade, index: 1, targets: [{ object: a }] }), 0)
    expect([chars(r, a).power, chars(r, a).toughness]).toEqual([5, 5])
  })

  it('replays to the same state (determinism)', () => {
    const begin = run(game())
    let [r, boots] = put(begin, 'p1', 'Swiftfoot Boots', 'battlefield')
    let a: string
    ;[r, a] = put(r, 'p1', 'Test Bear', 'battlefield')
    r = equip(r, boots, a)
    const again = replay(begin.state, r.actions)
    expect(again.ok && again.state).toEqual(r.state)
  })
})
