// Turn structure (CR 500), priority (CR 117) and stack resolution (CR 608).

import type { Tx } from './tx'
import { STEPS, type Ability, type GameState, type PlayerId, type StackItem, type Step, type TargetSpec } from './types'
import { applyAbility, attach } from './effects/apply'
import { castTargetsOf, stillLegal } from './effects/targets'
import { onCombatStep } from './combat'
import { clearPassUntil } from './stops'
import { putTriggersOnStack } from './triggers'
import { endEffects } from './continuous'
import { nextDamagePhase } from './damage'
import { addMana, emptyPools } from './mana'
import { drawCards, isPermanentCard, moveObject } from './zones'

// Players still in the game, in turn order starting from `from` (APNAP when `from` is the active player).
export function playersInOrder(state: GameState, from: PlayerId): PlayerId[] {
  const start = Math.max(0, state.seats.indexOf(from))
  const ordered = [...state.seats.slice(start), ...state.seats.slice(0, start)]
  return ordered.filter((id) => !state.players[id]?.lost)
}

export function nextPlayerAfter(state: GameState, current: PlayerId): PlayerId | undefined {
  const i = state.seats.indexOf(current)
  for (let k = 1; k <= state.seats.length; k++) {
    const id = state.seats[(i + k) % state.seats.length]!
    if (!state.players[id]?.lost) return id
  }
  return undefined
}

// CR 603.3: triggered abilities go on the stack the next time a player would receive priority.
export function givePriority(tx: Tx, player: PlayerId) {
  putTriggersOnStack(tx, player)
  tx.s.priority = { player, passed: [] }
}

export function beginTurn(tx: Tx, player: PlayerId, number: number) {
  tx.s.turn = { number, active: player, step: 'untap', combat: null }
  const p = tx.player(player)
  p.landsPlayed = 0
  p.lastTurnStarted = number
  clearPassUntil(tx, player)
  tx.emit({ type: 'turnStarted', player, turn: number })
  enterStep(tx, 'untap')
}

// Enters `step`, performs its turn-based actions and skips steps where nobody gets priority.
export function goToStep(tx: Tx, step: Step) {
  enterStep(tx, step)
}

function enterStep(tx: Tx, step: Step) {
  const s = tx.s
  emptyPools(tx) // CR 500.4
  s.turn = { ...s.turn, step }
  tx.emit({ type: 'stepChanged', step, turn: s.turn.number })
  const active = s.turn.active

  if (step === 'untap') {
    // CR 502.3 untap; CR 502.4 no player receives priority.
    if (s.ruleset.autoUntap) {
      for (const id of s.battlefield) {
        const obj = s.objects[id]
        if (obj && obj.controller === active && obj.tapped) {
          tx.object(id).tapped = false
          tx.emit({ type: 'untapped', objectId: id })
        }
      }
    }
    enterStep(tx, 'upkeep')
    return
  }

  if (step === 'draw' && s.ruleset.autoDraw && !skipsFirstDraw(s)) drawCards(tx, active, 1)

  if (step === 'cleanup') {
    // CR 514.1: the active player discards down to the maximum hand size (with turn rules on; sandbox: by hand).
    const excess = (s.zones[active]?.hand.length ?? 0) - s.ruleset.maxHandSize
    if (s.ruleset.timingRules !== 'off' && excess > 0) {
      s.priority = null
      s.pending = { kind: 'discard', player: active, count: excess }
      return
    }
    finishCleanup(tx)
    return
  }

  if (onCombatStep(tx, step)) return
  givePriority(tx, active)
}

// CR 514.2–514.3: the rest of cleanup, then the next player's turn.
export function finishCleanup(tx: Tx) {
  const s = tx.s
  // CR 514.2: damage wears off and "until end of turn" effects end.
  for (const id of s.battlefield) {
    const obj = s.objects[id]!
    if (obj.damage || obj.deathtouchDamage || obj.ptMods.length) {
      const w = tx.object(id)
      w.damage = 0
      w.deathtouchDamage = false
      w.ptMods = []
    }
  }
  endEffects(tx)
  // CR 514.3: normally no priority in cleanup.
  const next = nextPlayerAfter(s, s.turn.active)
  if (next) beginTurn(tx, next, s.turn.number + 1)
}

// CR 103.8a: in a two-player game the starting player skips the draw of their first turn.
function skipsFirstDraw(s: GameState): boolean {
  return s.seats.length === 2 && s.turn.number === 1 && s.turn.active === s.startingPlayer
}

export function advanceStep(tx: Tx) {
  // CR 510.4: after the first-strike damage step comes a second combat damage step.
  if (tx.s.turn.step === 'combatDamage' && nextDamagePhase(tx.s)) {
    enterStep(tx, 'combatDamage')
    return
  }
  const index = STEPS.indexOf(tx.s.turn.step)
  const next = STEPS[index + 1] ?? 'cleanup'
  enterStep(tx, next)
}

// CR 608.2 / 608.3 (manual): permanents go to the battlefield, other cards to the owner's graveyard,
// abilities simply leave the stack.
export function resolveTop(tx: Tx) {
  let item = tx.s.stack[tx.s.stack.length - 1]
  if (!item) return
  // Épico 11, CR 608.2b: targets are checked again. When every one became illegal, the spell does nothing.
  if (item.targets?.length && !item.manual) {
    const specs = targetSpecsOf(tx, item)
    const legal = stillLegal(tx.s, specs, item.targets, { controller: item.controller, ...(item.objectId ? { sourceId: item.objectId } : {}) })
    if (!legal.length) return fizzle(tx, item)
    if (legal.length !== item.targets.length) {
      item = { ...item, targets: legal }
      tx.stack()[tx.s.stack.length - 1] = item
    }
  }
  // Épico 11: the automated part of the item happens first; the card then goes where it goes, as before. A choice
  // in the middle (a search) leaves the item on the stack until the player answers (finishResolution then).
  if (item.ability && !item.manual) {
    const ability = abilityOf(tx, item)
    if (ability && applyAbility(tx, item, ability)) return
  }
  finishResolution(tx, item)
}

// The end of a resolution: the partial card's manual note, then the card to the battlefield or graveyard.
export function finishResolution(tx: Tx, item: StackItem) {
  if (item.ability && !item.manual && item.ability.from === 'spell') {
    const source = item.objectId ?? item.sourceId
    const manual = source ? tx.s.objects[source]?.card.rules?.manualText : undefined
    if (manual?.length) tx.emit({ type: 'manualStep', text: manual.join(' '), ...(source ? { objectId: source } : {}) })
  }
  if (item.kind === 'card' && item.objectId) {
    const obj = tx.s.objects[item.objectId]!
    if (isPermanentCard(obj)) {
      moveObject(tx, obj.id, 'battlefield', { controller: item.controller })
      // CR 303.4f: an Aura spell enters attached to the object it targeted.
      const target = item.targets?.[0]
      if (obj.card.rules?.enchant && !item.manual && target && 'object' in target) attach(tx, obj.id, target.object)
    }
    else {
      const spellMana = obj.card.rules?.spellMana
      moveObject(tx, obj.id, 'graveyard')
      if (spellMana) addMana(tx, item.controller, spellMana, obj.id) // rituals: "Add {B}{B}{B}."
    }
  } else {
    tx.stack().pop()
  }
  tx.emit({ type: 'stackItemResolved', item })
  givePriority(tx, tx.s.turn.active)
}

function abilityOf(tx: Tx, item: StackItem): Ability | undefined {
  if (item.snapshot) return item.snapshot
  const source = item.objectId ?? item.sourceId
  const rules = source ? tx.s.objects[source]?.card.rules : undefined
  if (!item.ability || !rules) return undefined
  if (item.ability.from === 'spell') return rules.spell
  if (item.ability.from === 'etb') return rules.etb?.[item.ability.index]
  return rules.activated?.[item.ability.index]
}

function targetSpecsOf(tx: Tx, item: StackItem): TargetSpec[] {
  if (item.snapshot) return item.snapshot.targets ?? []
  const source = item.objectId ?? item.sourceId
  const rules = source ? tx.s.objects[source]?.card.rules : undefined
  if (!rules) return []
  if (!item.ability) return item.kind === 'card' ? castTargetsOf(rules) : [] // an Aura (épico 12)
  if (item.ability.from === 'spell') return rules.spell?.targets ?? []
  if (item.ability.from === 'etb') return rules.etb?.[item.ability.index]?.targets ?? []
  return rules.activated?.[item.ability.index]?.targets ?? []
}

// CR 608.2b: a spell whose targets all became illegal is removed from the stack without effect; the card goes to its
// owner's graveyard (an ability simply leaves).
function fizzle(tx: Tx, item: StackItem) {
  if (item.kind === 'card' && item.objectId) moveObject(tx, item.objectId, 'graveyard')
  else tx.stack().pop()
  tx.emit({ type: 'stackItemFizzled', item })
  givePriority(tx, tx.s.turn.active)
}

// CR 117.4: when all players pass in succession, resolve the top of the stack or end the step.
export function passPriority(tx: Tx, player: PlayerId, auto = false) {
  const priority = tx.s.priority!
  const passed = [...priority.passed, player]
  tx.emit(auto ? { type: 'priorityPassed', player, auto: true } : { type: 'priorityPassed', player })
  const remaining = playersInOrder(tx.s, tx.s.turn.active).filter((id) => !passed.includes(id))
  if (remaining.length === 0) {
    if (tx.s.stack.length) resolveTop(tx)
    else advanceStep(tx)
    return
  }
  const next = playersInOrder(tx.s, player).find((id) => !passed.includes(id))!
  tx.s.priority = { player: next, passed }
}
