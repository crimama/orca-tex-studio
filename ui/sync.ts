export function mergeTexContent(base: string, outside: string, mine: string): string {
  if (mine === base) return outside
  if (outside === base) return mine
  if (outside === mine) return mine

  const baseLines = base.split('\n')
  const outLines = outside.split('\n')
  const myLines = mine.split('\n')

  // If edits are on disjoint prefix/suffix regions, combine cleanly; otherwise prefer outside
  // only where mine didn't change, keeping mine where mine changed and outside didn't.
  const maxLen = Math.max(baseLines.length, outLines.length, myLines.length)
  if (baseLines.length === outLines.length && baseLines.length === myLines.length) {
    const merged: string[] = []
    for (let i = 0; i < maxLen; i++) {
      const b = baseLines[i]
      const o = outLines[i]
      const m = myLines[i]
      if (m === b) merged.push(o)
      else if (o === b) merged.push(m)
      else merged.push(o) // external AI/disk edit wins on same-line conflict
    }
    return merged.join('\n')
  }

  // Non-equal lengths: check if one side only appended/edited suffix while other edited prefix
  let prefix = 0
  while (
    prefix < baseLines.length &&
    prefix < outLines.length &&
    prefix < myLines.length &&
    baseLines[prefix] === outLines[prefix] &&
    baseLines[prefix] === myLines[prefix]
  ) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < baseLines.length - prefix &&
    suffix < outLines.length - prefix &&
    suffix < myLines.length - prefix &&
    baseLines[baseLines.length - 1 - suffix] === outLines[outLines.length - 1 - suffix] &&
    baseLines[baseLines.length - 1 - suffix] === myLines[myLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const baseMid = baseLines.slice(prefix, baseLines.length - suffix)
  const outMid = outLines.slice(prefix, outLines.length - suffix)
  const myMid = myLines.slice(prefix, myLines.length - suffix)

  if (arraysEqual(baseMid, outMid)) return mine
  if (arraysEqual(baseMid, myMid)) return outside

  // Disjoint edits across different line blocks: find if outside changed only above/below mine
  let outPrefix = 0
  while (outPrefix < baseLines.length && outPrefix < outLines.length && baseLines[outPrefix] === outLines[outPrefix]) {
    outPrefix++
  }
  let mySuffix = 0
  while (
    mySuffix < baseLines.length &&
    mySuffix < myLines.length &&
    baseLines[baseLines.length - 1 - mySuffix] === myLines[myLines.length - 1 - mySuffix]
  ) {
    mySuffix++
  }
  const myEnd = baseLines.length - mySuffix
  if (outPrefix >= myEnd) {
    // Mine edited earlier lines; outside edited later lines
    const myChanged = myLines.slice(0, myLines.length - (baseLines.length - outPrefix))
    const outChanged = outLines.slice(outPrefix)
    return [...myChanged, ...outChanged].join('\n')
  }

  let myPrefix = 0
  while (myPrefix < baseLines.length && myPrefix < myLines.length && baseLines[myPrefix] === myLines[myPrefix]) {
    myPrefix++
  }
  let outSuffix = 0
  while (
    outSuffix < baseLines.length &&
    outSuffix < outLines.length &&
    baseLines[baseLines.length - 1 - outSuffix] === outLines[outLines.length - 1 - outSuffix]
  ) {
    outSuffix++
  }
  const outEnd = baseLines.length - outSuffix
  if (myPrefix >= outEnd) {
    // Outside edited earlier lines; mine edited later lines
    const outChanged = outLines.slice(0, outLines.length - (baseLines.length - myPrefix))
    const myChanged = myLines.slice(myPrefix)
    return [...outChanged, ...myChanged].join('\n')
  }

  // Overlapping structural edit: preserve external (e.g., AI agent) edit safely
  return outside
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function startTexDocumentSession() {
  if (!orca.document) {
    throw new Error('Custom editor document API is unavailable')
  }
  return orca.document.session<string>({
    decode: (content) => (content.kind === 'text' ? content.text : ''),
    encode: (text) => ({ kind: 'text', text }),
    merge: (base, outside, mine) => mergeTexContent(base, outside, mine),
    debounceMs: 220
  })
}
