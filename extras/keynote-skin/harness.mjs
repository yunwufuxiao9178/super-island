// Local smoke harness: runs the client bundle's factory and each registered
// component in a stubbed browser environment so runtime errors surface here
// instead of only as a blank slot in the running app.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const requireFromHere = createRequire(import.meta.url)

// --- minimal React stand-in -------------------------------------------------
let hookIndex = 0
const hookValues = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  Fragment: Symbol('Fragment'),
  useState: (init) => {
    const i = hookIndex++
    if (!(i in hookValues)) hookValues[i] = typeof init === 'function' ? init() : init
    return [hookValues[i], (next) => { hookValues[i] = typeof next === 'function' ? next(hookValues[i]) : next }]
  },
  useEffect: () => {},
  useRef: (init) => {
    const i = hookIndex++
    if (!(i in hookValues)) hookValues[i] = { current: init === undefined ? null : init }
    return hookValues[i]
  },
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useSyncExternalStore: (subscribe, get) => get(),
}

// --- browser stubs ----------------------------------------------------------
const listeners = new Map()
const addListener = (target, type, fn) => listeners.set(`${target}:${type}`, fn)
const element = () => {
  const style = new Map()
  return {
    style: { setProperty: (k, v) => style.set(k, v), removeProperty: (k) => style.delete(k), getPropertyValue: (k) => style.get(k) ?? '' },
    setAttribute() {}, removeAttribute() {}, append() {}, remove() {}, textContent: '', id: '',
    addEventListener: (...args) => addListener('el', ...args), removeEventListener() {},
  }
}
const head = { append() {} }
globalThis.window = {
  __ModuleLoader__: { load: (definition) => { globalThis.__definition = definition } },
  localStorage: { getItem: () => null, setItem() {} },
  addEventListener: (...args) => addListener('window', ...args),
  removeEventListener() {},
  getSelection: () => null,
  requestAnimationFrame: (fn) => { return 0 },
  cancelAnimationFrame() {},
  innerWidth: 1600,
  innerHeight: 1000,
}
globalThis.document = {
  documentElement: element(),
  head,
  body: element(),
  createElement: () => element(),
  addEventListener: (...args) => addListener('document', ...args),
  removeEventListener() {},
  getElementById: () => null,
}
globalThis.localStorage = window.localStorage
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.requestAnimationFrame = window.requestAnimationFrame
globalThis.cancelAnimationFrame = () => {}
globalThis.getSelection = () => null

// --- load the bundle --------------------------------------------------------
const code = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
new Function('window', 'document', 'localStorage', 'matchMedia', code)(window, document, localStorage, matchMedia)

const definition = globalThis.__definition
if (!definition) throw new Error('bundle did not register a module definition')

const exports = definition.factory((id) => {
  if (id === 'react') return React
  throw new Error(`unexpected require("${id}")`)
})

const registered = []
const theme = {
  overrideTokens: (source, tokens) => { return () => {} },
  getTheme: () => ({ preference: 'dark', active: { id: 'dark' } }),
  setTheme() {},
}

const ctx = {
  theme,
  slots: {
    inject: (ownerKey, callback) => { callback() },
    register: (options, Component) => { registered.push({ options, Component }); return () => {} },
  },
  effect: (register) => { const dispose = register(); return dispose },
  on: () => () => {},
  locale: { bind: () => (key) => key },
  inject: (services, callback) => { callback(ctx) },
}

console.log('exports.inject =', JSON.stringify(exports.inject))
exports.apply(ctx)

console.log('registered slots:')
for (const entry of registered) console.log(' -', entry.options.name, entry.options.id, 'order', entry.options.order)

// Render each component's body once; hook order is reset per component.
for (const entry of registered) {
  hookIndex = 0
  hookValues.length = 0
  try {
    const tree = entry.Component({})
    console.log('rendered', entry.options.id, '->', typeof tree)
  } catch (error) {
    console.error('RENDER FAILED', entry.options.id, '\n', error?.stack ?? error)
    process.exitCode = 1
  }
}
